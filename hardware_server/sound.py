"""Keep the Windows default speaker unmuted at the volume chosen for this kiosk."""
import ctypes
from uuid import UUID

CLSID_ENUMERATOR = "BCDE0395-E52F-467C-8E3D-C4579291692E"
IID_ENUMERATOR = "A95664D2-9614-4F35-A746-DE8DB63617E6"
IID_ENDPOINT_VOLUME = "5CDF2C82-841E-4546-9722-0CF74078229A"
CLSCTX_ALL = 23


def _guid(value):
    return (ctypes.c_ubyte * 16).from_buffer_copy(UUID(value).bytes_le)


def _call(pointer, index, argtypes, *args):
    """Call one COM vtable method; HRESULT raises OSError on failure."""
    vtable = ctypes.cast(pointer, ctypes.POINTER(ctypes.POINTER(ctypes.c_void_p))).contents
    return ctypes.WINFUNCTYPE(ctypes.HRESULT, ctypes.c_void_p, *argtypes)(vtable[index])(pointer, *args)


def _release(pointer):
    if pointer:
        vtable = ctypes.cast(pointer, ctypes.POINTER(ctypes.POINTER(ctypes.c_void_p))).contents
        ctypes.WINFUNCTYPE(ctypes.c_ulong, ctypes.c_void_p)(vtable[2])(pointer)


class SpeakerVolume:
    """IAudioEndpointVolume of the current default output. Use on one thread."""

    def __enter__(self):
        self.endpoint = ctypes.c_void_p()
        enumerator, device = ctypes.c_void_p(), ctypes.c_void_p()
        self.ole32 = ctypes.WinDLL("ole32")
        # S_FALSE also needs CoUninitialize; RPC_E_CHANGED_MODE does not.
        self.initialized = self.ole32.CoInitializeEx(None, 0) >= 0
        try:
            create = self.ole32.CoCreateInstance
            create.restype = ctypes.HRESULT
            create.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_ulong, ctypes.c_void_p, ctypes.c_void_p]
            create(_guid(CLSID_ENUMERATOR), None, CLSCTX_ALL, _guid(IID_ENUMERATOR), ctypes.byref(enumerator))
            # GetDefaultAudioEndpoint(eRender, eConsole)
            _call(enumerator, 4, [ctypes.c_int, ctypes.c_int, ctypes.c_void_p], 0, 0, ctypes.byref(device))
            _call(device, 3, [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_void_p, ctypes.c_void_p],
                  _guid(IID_ENDPOINT_VOLUME), CLSCTX_ALL, None, ctypes.byref(self.endpoint))
        finally:
            _release(device)
            _release(enumerator)
            if not self.endpoint:
                self.__exit__()
        return self

    def __exit__(self, *_):
        _release(self.endpoint)
        self.endpoint = ctypes.c_void_p()
        if self.initialized:
            self.initialized = False
            self.ole32.CoUninitialize()

    def get(self):
        level, muted = ctypes.c_float(), ctypes.c_int()
        _call(self.endpoint, 9, [ctypes.c_void_p], ctypes.byref(level))
        _call(self.endpoint, 15, [ctypes.c_void_p], ctypes.byref(muted))
        return level.value, bool(muted.value)

    def set_level(self, level):
        _call(self.endpoint, 7, [ctypes.c_float, ctypes.c_void_p], level, None)

    def unmute(self):
        _call(self.endpoint, 14, [ctypes.c_int, ctypes.c_void_p], 0, None)


def ensure_sound(percent, speaker=SpeakerVolume):
    """Return True only when Windows had to be corrected."""
    if isinstance(percent, bool) or not isinstance(percent, int) or not 10 <= percent <= 100:
        raise ValueError("invalid volume")
    with speaker() as output:
        level, muted = output.get()
        wrong_level = abs(level - percent / 100) > 0.015
        if wrong_level:
            output.set_level(percent / 100)
        if muted:
            output.unmute()
        return wrong_level or muted
