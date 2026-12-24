import asyncio
import hmac
import json
import logging
import os
import struct
import sys

import websockets

from acceptor import OnePlusAcceptor
from bac2400 import Bac2400
from multi3400 import Multi3400
from dispenser import OnePlusDispenser
from printer import BixolonPrinter
from card_dispenser import CardDispenser, card_enabled
from hardware_profile import hardware_profile
from sound import ensure_sound

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s - %(name)s - %(levelname)s - %(message)s",
)
logger = logging.getLogger("HardwareServer")

# Packaging check only: load the bundled SDK without opening COM ports.
if "--self-test" in sys.argv:
    sdk_name = "BXLPAPI_x64.dll" if struct.calcsize("P") == 8 else "BXLPAPI.dll"
    sdk_path = os.path.join(os.path.dirname(__file__), "bin", sdk_name)
    if not os.path.isfile(sdk_path):
        raise FileNotFoundError(f"Bundled Bixolon SDK missing: {sdk_name}")
    BixolonPrinter("SELF-TEST-NO-PORT", sdk_dll_path=sdk_path)._load_sdk()
    print("KioskHardware imports and bundled Bixolon SDK OK (no device connection)")
    sys.exit(0)


def load_local_hardware_env():
    env_path = os.path.join(os.path.dirname(__file__), "..", ".env.local")
    wanted = {
        "KIOSK_PROPERTY_ID", "KIOSK_PROPERTY", "NEXT_PUBLIC_KIOSK_PROPERTY_ID",
        "BAC2400_PORT", "BOARD3400_PORT", "PRINTER_PORT", "DISPENSER_PORT", "ACCEPTOR_PORT",
        "KIOSK_BUILDING", "KIOSK_HARDWARE", "MULTI3400_BD1_VALUE", "CARD_DISPENSER_ENABLED", "CARD_DISPENSER_PORT", "CARD_DISPENSER_ADDRESS",
    }
    try:
        with open(env_path, encoding="utf-8-sig", errors="ignore") as env_file:
            for raw_line in env_file:
                key, separator, value = raw_line.strip().partition("=")
                if separator and key in wanted and key not in os.environ:
                    os.environ[key] = value.strip().strip("\"'")
    except FileNotFoundError:
        pass


load_local_hardware_env()

DISPENSER_PORT = os.environ.get("DISPENSER_PORT", "COM5")
ACCEPTOR_PORT = os.environ.get("ACCEPTOR_PORT", "COM4")
PRINTER_PORT = os.environ.get("PRINTER_PORT", "COM2")
PROPERTY_ID = (
    os.environ.get("KIOSK_PROPERTY_ID")
    or os.environ.get("KIOSK_PROPERTY")
    or os.environ.get("NEXT_PUBLIC_KIOSK_PROPERTY_ID")
    or "property3"
).lower()
HARDWARE_PROFILE = hardware_profile(PROPERTY_ID, os.environ.get("KIOSK_BUILDING"), os.environ)
USE_WOOSIM = HARDWARE_PROFILE == "beach-b"
USE_MULTI3400 = HARDWARE_PROFILE == "beach-b"
USE_BAC2400 = HARDWARE_PROFILE == "camp"
if HARDWARE_PROFILE is None:
    logger.error("Invalid KIOSK_HARDWARE for %s; cash, printer and card devices disabled", PROPERTY_ID)
try:
    # Beach D's BD1 holds 10,000-won notes; Beach B's holds 5,000-won notes.
    MULTI3400_BD1_VALUE = int(os.environ.get("MULTI3400_BD1_VALUE", "10000" if PROPERTY_ID == "property1" else "5000"))
except ValueError:
    MULTI3400_BD1_VALUE = None  # Invalid local configuration must never issue a payout.

multi3400 = Multi3400(
    os.environ.get("BAC2400_PORT") or os.environ.get("BOARD3400_PORT") or "COM5", MULTI3400_BD1_VALUE
) if USE_MULTI3400 else None

bac2400 = Bac2400(
    os.environ.get("BAC2400_PORT") or os.environ.get("BOARD3400_PORT") or "COM5"
) if USE_BAC2400 else None
dispenser = OnePlusDispenser(DISPENSER_PORT) if HARDWARE_PROFILE == "oneplus" else None
acceptor = OnePlusAcceptor(ACCEPTOR_PORT) if HARDWARE_PROFILE == "oneplus" else None
printer = BixolonPrinter(PRINTER_PORT, baud_rate=115200) if HARDWARE_PROFILE == "oneplus" else None

# Only Electron creates this per-launch secret. Card contents are never broadcast.
CARD_BRIDGE_TOKEN = os.environ.get("CARD_BRIDGE_TOKEN", "")
card_dispenser = None
if card_enabled(os.environ) and len(CARD_BRIDGE_TOKEN) == 64:
    import re
    card_port = os.environ.get("CARD_DISPENSER_PORT", "").upper()
    card_address = os.environ.get("CARD_DISPENSER_ADDRESS", "00")
    occupied_ports = {DISPENSER_PORT.upper(), ACCEPTOR_PORT.upper(), PRINTER_PORT.upper(),
                      os.environ.get("TOSS_FRONT_SERIAL_PATH", "").upper()}
    if re.fullmatch(r"COM[1-9]\d{0,2}", card_port) and card_port not in occupied_ports and re.fullmatch(r"0[0-9]|1[0-5]", card_address):
        card_dispenser = CardDispenser(card_port, card_address.encode("ascii"))

connected_clients = set()
card_tasks = set()
sound_task = None
sound_error = None
shutdown_event = None


async def handle_card_command(websocket, message):
    request_id = message.get("requestId")
    token = message.get("token")
    if not isinstance(request_id, str) or len(request_id) > 80 or not isinstance(token, str) or \
            len(token) != 64 or not token.isascii() or not CARD_BRIDGE_TOKEN or not hmac.compare_digest(token, CARD_BRIDGE_TOKEN):
        return
    result = {"success": False, "reason": "disabled", "settled": True}
    try:
        if card_dispenser and card_enabled(os.environ):
            loop = asyncio.get_running_loop()
            def progress(value):
                future = asyncio.run_coroutine_threadsafe(websocket.send(json.dumps({
                    "type": "card_progress", "requestId": request_id, **value})), loop)
                # Retrieve send errors without echoing card-bearing request bodies.
                future.add_done_callback(lambda completed: completed.exception())
            command = message.get("type")
            if command == "card_register":
                result = await asyncio.to_thread(card_dispenser.register, message.get("profile"), progress)
            elif command == "card_issue":
                result = await asyncio.to_thread(card_dispenser.issue, message.get("record"), progress, message.get("issueMode", "full"))
            elif command == "card_return":
                result = await asyncio.to_thread(card_dispenser.accept_return, progress)
            elif command in ("card_status", "card_capture", "card_reset"):
                result = await asyncio.to_thread(getattr(card_dispenser, command[5:]))
            else:
                result = {"success": False, "reason": "invalid_command", "settled": True}
        await websocket.send(json.dumps({"type": "card_result", "requestId": request_id, **result}))
    except Exception:
        logger.warning("Card operation result unavailable; operator inspection required")


async def handle_sound(volume):
    """Runs beside device commands; a stuck audio driver must not delay cash or cards."""
    global sound_error
    try:
        if await asyncio.to_thread(ensure_sound, volume):
            logger.info("Speaker restored to %s%%", volume)
        sound_error = None
    except Exception as exc:
        # No speaker or no audio service repeats every check, so log each cause once.
        if str(exc) != sound_error:
            sound_error = str(exc)
            logger.warning("Speaker check failed: %s", exc)


async def broadcast(message):
    if connected_clients:
        msg_str = json.dumps(message)
        clients = list(connected_clients)
        results = await asyncio.gather(*[client.send(msg_str) for client in clients], return_exceptions=True)
        for client, result in zip(clients, results):
            if isinstance(result, Exception):
                connected_clients.discard(client)
                logger.warning("Removed disconnected broadcast client")


def dispenser_callback(data):
    asyncio.run_coroutine_threadsafe(
        broadcast({"type": "dispenser_data", "data": list(data)}),
        main_loop,
    )


def acceptor_callback(data):
    acceptor.process_incoming(
        data,
        lambda msg: asyncio.run_coroutine_threadsafe(broadcast(msg), main_loop),
    )


def bac2400_callback(data):
    for message in (multi3400 or bac2400).process_incoming(data):
        asyncio.run_coroutine_threadsafe(broadcast(message), main_loop)


def legacy_packet(command1, command2, data):
    return bytes([0x24, command1, command2, data, (command1 + command2 + data) & 0xFF])


def handle_bac2400_message(message):
    board = multi3400 or bac2400
    command_type = message.get("type")
    if command_type == "cash_board_recover":
        return board.recover(message.get("target"), message.get("requestId"))
    if command_type == "raw_acceptor":
        return board.handle_acceptor_command(bytes(message.get("data", [])))
    if command_type == "raw_dispenser":
        return board.handle_dispenser_command(bytes(message.get("data", [])))

    acceptor_commands = {
        "acceptor_enable": (0x53, 0x41, 0x0D),
        "acceptor_disable": (0x53, 0x41, 0x0E),
        "acceptor_stack": (0x53, 0x41, 0x09),
        "acceptor_return": (0x53, 0x41, 0x06),
        "acceptor_get_bill": (0x47, 0x42, 0x3F),
        "acceptor_reset": (0x52, 0x53, 0x54),
    }
    if command_type in acceptor_commands:
        return board.handle_acceptor_command(legacy_packet(*acceptor_commands[command_type]))
    if command_type == "acceptor_config":
        return board.handle_acceptor_command(legacy_packet(0x53, 0x43, message.get("value", 0x3C)))
    if command_type == "dispense":
        return board.handle_dispenser_command(legacy_packet(0x44, message.get("count", 1), 0x53))
    if command_type == "dispenser_status":
        return board.handle_dispenser_command(legacy_packet(0x53, 0, 0) if multi3400 else legacy_packet(0x53, 0x74, 0x3F))
    if command_type == "dispenser_init":
        return board.handle_dispenser_command(legacy_packet(0x49, 0, 0))
    return None


async def poll_bac2400_payout():
    while True:
        if multi3400:
            for response in multi3400.poll():
                await broadcast(response)
            await asyncio.sleep(0.05)
            continue
        for response in bac2400.expire_operations():
            await broadcast(response)
        if bac2400.payout_in_progress:
            bac2400.query_dispenser()
        await asyncio.sleep(0.25)


async def handle_client(websocket, *args):
    global sound_task
    connected_clients.add(websocket)
    logger.info(f"Client connected. Total clients: {len(connected_clients)}")
    try:
        async for message in websocket:
            cmd_type = None
            try:
                msg = json.loads(message)
                if not isinstance(msg, dict):
                    raise ValueError("Command must be an object")
                cmd_type = msg.get("type")

                if isinstance(cmd_type, str) and cmd_type.startswith("card_"):
                    task = asyncio.create_task(handle_card_command(websocket, msg))
                    card_tasks.add(task)
                    task.add_done_callback(card_tasks.discard)
                    continue

                if cmd_type == "sound_ensure":
                    if sound_task is None or sound_task.done():
                        sound_task = asyncio.create_task(handle_sound(msg.get("volume")))
                    continue

                if HARDWARE_PROFILE is None and cmd_type not in ("ping", "printer_status", "shutdown"):
                    await websocket.send(json.dumps({"type": "error", "reason": "invalid_hardware_profile"}))
                    continue

                if multi3400 or bac2400:
                    responses = handle_bac2400_message(msg)
                    if responses is not None:
                        for response in responses:
                            await broadcast(response)
                        continue

                if cmd_type == "dispense":
                    dispenser.dispense(msg.get("count", 1))
                elif cmd_type == "dispenser_status":
                    dispenser.check_status()
                elif cmd_type == "dispenser_init":
                    dispenser.initialize()
                elif cmd_type == "acceptor_enable":
                    acceptor.enable_acceptance()
                elif cmd_type == "acceptor_disable":
                    acceptor.disable_acceptance()
                elif cmd_type == "acceptor_stack":
                    acceptor.stack_bill()
                elif cmd_type == "acceptor_return":
                    acceptor.return_bill()
                elif cmd_type == "acceptor_get_bill":
                    acceptor.get_bill_data()
                elif cmd_type == "acceptor_reset":
                    acceptor.reset()
                elif cmd_type == "acceptor_config":
                    acceptor.set_config(msg.get("value", 0x3C))
                elif cmd_type == "printer_print" and printer:
                    text = msg.get("text", "")
                    if text:
                        printer.print_text(
                            text,
                            alignment=msg.get("alignment", printer.ALIGNMENT_LEFT),
                            attribute=msg.get("attribute", printer.FONT_DEFAULT),
                            text_size=msg.get("text_size", printer.TEXT_SIZE_NORMAL),
                            code_page=msg.get("code_page", printer.CODE_PAGE_KS5601),
                        )
                elif cmd_type == "printer_cut" and printer:
                    printer.cut_paper()
                elif cmd_type == "printer_raw" and printer:
                    raw_data = msg.get("data", "")
                    if raw_data:
                        if isinstance(raw_data, list):
                            data = bytes(raw_data)
                        else:
                            data = bytes.fromhex(raw_data.replace(" ", ""))
                        printer.send_command(data)
                elif cmd_type == "raw_dispenser":
                    dispenser.send(bytes(msg.get("data", [])))
                elif cmd_type == "raw_acceptor":
                    acceptor.send(bytes(msg.get("data", [])))
                elif cmd_type == "ping":
                    await websocket.send(json.dumps({"type": "pong"}))
                elif cmd_type == "printer_status":
                    if printer and not printer.is_connected:
                        printer.connect()
                    await websocket.send(json.dumps({"type": "printer_status", "ready": bool(printer and printer.is_connected)}))
                elif cmd_type == "shutdown" and shutdown_event and isinstance(msg.get("token"), str) and \
                        len(msg["token"]) == 64 and CARD_BRIDGE_TOKEN and hmac.compare_digest(msg["token"], CARD_BRIDGE_TOKEN):
                    await websocket.send(json.dumps({"type": "shutdown_ack"}))
                    shutdown_event.set()
            except json.JSONDecodeError:
                logger.error("Invalid JSON received")
            except Exception as exc:
                logger.error(f"Error processing command({cmd_type}): {exc}")
    except websockets.exceptions.ConnectionClosed as exc:
        logger.info(
            f"Client disconnected (Code: {exc.code}, Reason: {exc.reason})"
        )
    except Exception as exc:
        logger.error(f"Unexpected error in client handler: {exc}")
    finally:
        connected_clients.discard(websocket)
        logger.info(f"Client removed. Total clients: {len(connected_clients)}")


async def main():
    global main_loop, shutdown_event
    main_loop = asyncio.get_running_loop()
    shutdown_event = asyncio.Event()

    if card_dispenser:
        card_dispenser.connect()

    if multi3400:
        logger.info("%s building=%s: using MULTI3400 FE adapter on %s (BD1=%s won)",
                    PROPERTY_ID, os.environ.get("KIOSK_BUILDING", ""), multi3400.port, MULTI3400_BD1_VALUE)
        multi3400.connect()
        multi3400.start(bac2400_callback)
        asyncio.create_task(poll_bac2400_payout())
    elif bac2400:
        logger.info("%s building=%s: using BAC-2400/3400 adapter (BV1/BD1) on %s; firmware unverified",
                    PROPERTY_ID, os.environ.get("KIOSK_BUILDING", ""), bac2400.port)
        bac2400.connect()
        bac2400.start(bac2400_callback)
        asyncio.create_task(poll_bac2400_payout())
    elif dispenser and acceptor:
        dispenser.connect()
        dispenser.start(dispenser_callback)
        acceptor.connect()
        acceptor.start(acceptor_callback)

    if printer:
        printer.connect()
    else:
        logger.info("Windows printer driver manages receipt printing")

    logger.info("Starting WebSocket server on ws://localhost:8082")
    # Only the native Electron bridge connects here; web pages must never issue cash/printer commands.
    try:
        async with websockets.serve(handle_client, "localhost", 8082, origins=[None], max_size=65536):
            await shutdown_event.wait()
    finally:
        if card_dispenser:
            card_dispenser.stop()
        if multi3400:
            multi3400.stop()
        elif bac2400:
            bac2400.stop()
        elif dispenser and acceptor:
            dispenser.stop()
            acceptor.stop()
        if printer:
            printer.disconnect()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        logger.info("Server interrupted")
