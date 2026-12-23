// Actual TSX callbacks with fake hooks/storage/devices. No production APIs or hardware.
// Browser journeys are tested separately; this harness is not a React lifecycle simulator.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { randomUUID } = require('node:crypto');
const text = n => n == null || typeof n === 'boolean' ? '' : Array.isArray(n) ? n.map(text).join(' ') : typeof n !== 'object' ? String(n) : text(n.props?.children);
const nodes = n => !n || typeof n !== 'object' ? [] : Array.isArray(n) ? n.flatMap(nodes) : [n, ...nodes(n.props?.children)];
function load(file, extra = {}, globals = {}) {
  const values = [], effects = [], renderEffects = [], callbacks = []; let index = 0, first = true;
  const element = (type, props) => ({ type, props });
  const react = {
    useState(initial) { const i = index++; if (!(i in values)) values[i] = typeof initial === 'function' ? initial() : initial;
      return [values[i], v => values[i] = typeof v === 'function' ? v(values[i]) : v]; },
    useMemo: fn => fn(),
    useRef(initial) { const i = index++; if (!(i in values)) values[i] = { current: initial }; return values[i]; },
    useEffect(fn) { renderEffects.push(fn); if (first) effects.push(fn); }, useCallback: fn => { callbacks.push(fn); return fn; },
    createContext: () => ({ Provider: 'Provider' }), useContext: () => undefined,
  };
  const deps = { react, 'react/jsx-runtime': { jsx: element, jsxs: element }, 'lucide-react': {},
    '@/lib/hardware-timeout': { hardwareCallWithin: async call => call() },
    '@/components/remote-key-listener': { RemoteKeyListener: 'RemoteKeyListener' },
    '@/components/beach-room-guide': { default: 'BeachRoomGuide' },
    '@/components/check-in-card-progress': { default: 'CardProgress' },
    '@/lib/check-in-card': { checkCardBeforePayment: async () => {}, issueCheckInCard: async () => undefined, cardFailure: () => '카드 발급 실패' },
    '@/lib/on-site-preflight': { checkOnSiteBeforePayment: async () => {} },
    '@/contexts/admin-context': { useAdmin: () => ({ password: '', authenticating: false, authenticate: async () => false, lock() {} }) },
    '@/components/payment-recovery-panel': { default: 'PaymentRecoveryPanel' }, ...extra };
  for (const name of ['button', 'card', 'input', 'label', 'alert']) deps['@/components/ui/' + name] ||= {
    Button: 'button', Card: 'div', CardContent: 'div', CardHeader: 'div', CardTitle: 'h2', Input: 'input', Label: 'label', Alert: 'div', AlertDescription: 'p',
  };
  const exports = {};
  const compiled = ts.transpileModule(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  vm.runInNewContext(compiled, { exports, require(name) {
    if (name === '@/lib/reservation-collection' && !(name in deps)) return load('lib/reservation-collection.ts', {}, globals).exports;
    assert(name in deps, `Unexpected dependency ${name}`); return deps[name]; },
    console: { log() {}, warn() {}, error() {} }, Date, URL, URLSearchParams, AbortSignal, ...globals });
  let tree;
  return { exports, effects, renderEffects, callbacks,
    render(props = {}, name = 'default') { index = 0; callbacks.length = 0; renderEffects.length = 0; tree = exports[name](props); first = false; return tree; },
    button(label) { const matches = nodes(tree).filter(n => n.type === 'button' && (n.props['aria-label'] || text(n).trim()) === label); assert.equal(matches.length, 1, `Button ${label}; actual ${text(tree)}`); return matches[0].props; },
    component(type) { return nodes(tree).find(n => n.type === type); },
    visible(value) { return text(tree).includes(value); },
  };
}
function storage(seed) {
  const map = new Map(Object.entries(seed || {})); let broken = false;
  return { map, break() { broken = true; }, getItem: k => map.get(k) || null,
    setItem(k, v) { if (broken) throw new Error('disk full'); map.set(k, v); }, removeItem(k) { if (broken) throw new Error('disk full'); map.delete(k); } };
}
async function paymentContext(saved, electronAPI) {
  const localStorage = storage(saved ? { 'kiosk-payment-recovery-v1': saved } : {});
  const h = load('contexts/payment-context.tsx', {}, { window: { localStorage, electronAPI } });
  const render = () => h.render({ children: null }, 'PaymentProvider').props.value;
  render(); for (const effect of h.effects) await effect();
  return { localStorage, render, activateOperations: () => { render(); return h.renderEffects.at(-1)(); }, get value() { return render(); } };
}

test('remote settlement archives current memory and clears only unchanged evidence after native confirmation', async () => {
  for (const outcome of ['success', 'failed', 'changed']) {
    let receive, archived;
    const saved = JSON.stringify({ isActive: true, method: 'cash', acceptedAmount: 70000, requiredAmount: 70000, acceptedBills: [50000, 10000, 10000], sessionStartTime: 1000, recoveryRequired: '예약 충돌' });
    const h = await paymentContext(saved, { paymentRecovery: {
      onOperationsRequest: callback => { receive = callback; return () => {}; },
      archiveRemote: async input => { archived = input;
        if (outcome === 'changed') h.localStorage.map.set('kiosk-payment-recovery-v1', saved + ' ');
        return { success: outcome !== 'failed', archiveId: 'QA-encrypted-archive' };
      },
    } });
    h.localStorage.map.set('device-setting', 'keep'); h.activateOperations();
    const state = await receive({ kind: 'snapshot' });
    assert.equal(state.raw, saved); assert.equal(JSON.parse(state.memory).acceptedAmount, 70000);
    const command = { request: { id: 'QA-signed-command' } };
    const result = await receive({ kind: 'recover', command });
    assert.equal(archived.command, command); assert.equal(archived.memorySnapshot, state.memory);
    assert.equal(result.success, outcome === 'success');
    assert.equal(h.value.paymentSession.isActive, outcome !== 'success');
    assert.equal(h.localStorage.getItem('device-setting'), 'keep');
    assert.equal(h.localStorage.getItem('kiosk-payment-recovery-v1') === null, outcome === 'success');
  }
});

test('remote card delivery waits for idle, sends card before receipt, and exposes partial failures', async () => {
  for (const scenario of ['success', 'not-idle', 'printer-offline', 'card-failed', 'print-failed']) {
    const calls = [], busy = []; let interval, availableCalls = 0, queries = 0
    const h = load('components/remote-key-listener.tsx', {
      '@/lib/printer-utils': { autoConnectPrinter: async () => scenario !== 'printer-offline',
        printRoomInfoReceipt: async () => { calls.push('print'); return scenario !== 'print-failed' } },
    }, {
      window: { electronAPI: { cardKey: { available: async () => { availableCalls++; return true },
        issueRemote: async () => { calls.push('card'); return { success: scenario !== 'card-failed', reason: 'empty', settled: true } } } } },
      fetch: async (_url, options = {}) => {
        if (options.method !== 'POST') return Response.json({ jobs: queries++ ? [] : [{ id: 'synthetic-job', expiresAt: Date.now() + 600000 }] })
        const { action } = JSON.parse(options.body); calls.push(action)
        return Response.json(action === 'claim' ? { envelope: {}, receipt: { roomNumber: 'C103', password: '', floor: '1F' } } : { success: true })
      },
      setInterval: callback => { interval = callback; return 1 }, clearInterval() {}, setTimeout,
    })
    h.render({ idle: scenario !== 'not-idle', onBusy: value => busy.push(value) }, 'RemoteKeyListener')
    const cleanups = h.effects.map(effect => effect())
    for (let n = 0; n < 4; n++) await new Promise(resolve => setImmediate(resolve))
    const expected = scenario === 'not-idle' ? [] : scenario === 'printer-offline' ? ['claim', 'fail'] :
      scenario === 'card-failed' ? ['claim', 'card', 'fail'] : ['claim', 'card', 'printing', 'print', scenario === 'print-failed' ? 'fail' : 'complete']
    assert.deepEqual(calls, expected, scenario)
    assert.deepEqual(busy, scenario === 'not-idle' ? [] : [true, false])
    interval()
    for (let n = 0; n < 3; n++) await new Promise(resolve => setImmediate(resolve))
    assert.equal(availableCalls, scenario === 'not-idle' ? 0 : 1, 'queue polling must not keep native updater busy')
    for (const cleanup of cleanups) cleanup?.()
  }
})
for (const failure of [409, 400, 503, 'network']) {
  test(`remote claim ${failure} stays invisible and backs off per job from 30 seconds to five minutes`, async () => {
    let now = 100000, interval
    const busy = [], attempts = []
    const jobs = [{ id: 'retry-job', expiresAt: now + 2000000 }]
    class Clock extends Date { static now() { return now } }
    const h = load('components/remote-key-listener.tsx', {
      '@/lib/printer-utils': { autoConnectPrinter: async () => assert.fail('unclaimed job connected printer'),
        printRoomInfoReceipt: async () => assert.fail('unclaimed job printed') },
    }, {
      Date: Clock,
      window: { electronAPI: { cardKey: { available: async () => true,
        issueRemote: async () => assert.fail('unclaimed job issued card') } } },
      fetch: async (_url, options = {}) => {
        if (options.method !== 'POST') return Response.json({ jobs })
        const request = JSON.parse(options.body)
        assert.equal(request.action, 'claim')
        attempts.push({ id: request.id, at: now })
        if (failure === 'network') throw Error('offline')
        return Response.json({ error: '이미 처리된 요청입니다.' }, { status: failure })
      },
      setInterval: callback => { interval = callback; return 1 }, clearInterval() {},
    })
    const props = { idle: true, onBusy: value => busy.push(value) }
    const settle = async () => {
      for (let n = 0; n < 3; n++) await new Promise(resolve => setImmediate(resolve))
      assert.equal(h.render(props, 'RemoteKeyListener'), null, 'claim failures must show neither overlay nor toast')
      assert.deepEqual(busy, [])
    }
    h.render(props, 'RemoteKeyListener')
    const cleanup = h.effects[0]()
    await settle()
    assert.equal(attempts.length, 1)
    const firstJob = jobs.shift()
    interval(); await settle()
    jobs.push(firstJob); interval(); await settle()
    assert.equal(attempts.length, 1, 'a transient empty queue must not reset the same job backoff')
    for (const delay of [30000, 60000, 120000, 240000, 300000, 300000]) {
      const count = attempts.length
      now += delay - 1; interval(); await settle()
      assert.equal(attempts.length, count)
      now++; interval(); await settle()
      assert.equal(attempts.length, count + 1)
    }
    jobs.push({ id: 'another-job', expiresAt: now + 600000 })
    interval(); await settle()
    assert.equal(attempts.at(-1).id, 'another-job', 'one backed-off job must not block another')
    now = jobs[0].expiresAt
    const count = attempts.length
    jobs.pop(); interval(); await settle()
    assert.equal(attempts.length, count, 'expired jobs must not be claimed even at the retry boundary')
    cleanup()
  })
}

test('main recovery guard is set before storage changes and retained after a failed write', async () => {
  const guards = []
  let h
  h = await paymentContext(null, { paymentRecovery: { setDeviceRecoveryBlocked: blocked => {
    guards.push({ blocked, raw: h?.localStorage.getItem('kiosk-payment-recovery-v1') }); return true
  } } })
  assert.equal(guards[0].blocked, false)
  assert.equal(h.value.startPayment(10000, {}, 'cash'), true)
  assert.equal(guards[1].blocked, true); assert.equal(guards[1].raw, null)
  assert.equal(guards.at(-1).blocked, true)
  h.localStorage.break(); assert.equal(await h.value.cancelPayment(0), false)
  assert.equal(guards.at(-1).blocked, true)
  assert.equal(h.value.paymentSession.isActive, true)
})

test('saved and malformed journals block server restart', async () => {
  for (const saved of ['{broken', JSON.stringify({ isActive: true, acceptedAmount: 0, requiredAmount: 10000, acceptedBills: [] })]) {
    const guards = [], h = await paymentContext(saved, { paymentRecovery: { setDeviceRecoveryBlocked: blocked => { guards.push(blocked); return true } } })
    assert(guards.length && guards.every(Boolean)); assert.equal(h.localStorage.getItem('kiosk-payment-recovery-v1'), saved)
  }
})

for (const finish of ['completePayment', 'cancelPayment']) {
  test(`device recovery refusal does not prevent payment storage or ${finish}`, async () => {
    const guards = [], h = await paymentContext(null, { paymentRecovery: { setDeviceRecoveryBlocked: blocked => { guards.push(blocked); return false } } })
    assert.equal(h.value.startPayment(10000, { reservationId: 'QA-payment' }, 'cash'), true)
    const saved = JSON.parse(h.localStorage.getItem('kiosk-payment-recovery-v1'))
    assert.equal(saved.isActive, true); assert.equal(saved.requiredAmount, 10000); assert.equal(saved.method, 'cash')
    assert.equal(saved.reservationData.reservationId, 'QA-payment')
    assert.equal(h.value.paymentSession.isActive, true); assert.equal(h.value.storageError, '')
    assert.equal(h.value.paymentSession.recoveryRequired, undefined)
    assert.equal(await h.value[finish](), true)
    assert.equal(h.localStorage.getItem('kiosk-payment-recovery-v1'), null)
    assert.equal(h.value.paymentSession.isActive, false); assert.equal(h.value.storageError, '')
    assert.equal(h.value.paymentSession.recoveryRequired, undefined)
    assert.deepEqual(guards, [false, true, true, true, false])
  })
}

test('screen exception returns to kiosk entry after ten seconds without touching any stored records', () => {
  for (const href of ['http://localhost:3000?mode=web', 'http://localhost:3000/kiosk/D',
    'http://localhost:3000?mode=kiosk&popup=true&direct=payment']) {
    let callback, cancelled, delay
    const destinations = [], localStorage = storage({ 'kiosk-payment-recovery-v1': '{original}', 'device-setting': 'keep' })
    const h = load('components/kiosk-error-recovery.tsx', {}, { URL,
      window: { localStorage, location: { href, replace: url => destinations.push(url) } },
      setTimeout: (fn, ms) => { callback = fn; delay = ms; return 7 }, clearTimeout: id => cancelled = id })
    assert.equal(text(h.render()).trim(), '잠시 후 처음 화면으로 돌아갑니다')
    const cleanup = h.effects[0](); assert.equal(delay, 10000); assert.equal(destinations.length, 0)
    callback(); const target = new URL(destinations[0])
    assert.equal(target.pathname, '/'); assert.equal(target.searchParams.get('mode'), 'kiosk')
    assert.equal(target.searchParams.has('direct'), false)
    assert.equal(target.searchParams.get('popup') === 'true', href.includes('popup=true'))
    assert.equal(localStorage.getItem('kiosk-payment-recovery-v1'), '{original}')
    assert.equal(localStorage.getItem('device-setting'), 'keep')
    cleanup(); assert.equal(cancelled, 7)
    const deps = { '@/components/kiosk-error-recovery': { default: h.exports.default } }
    assert.equal(load('app/error.tsx', deps).exports.default, h.exports.default)
    const globalTree = load('app/global-error.tsx', deps).render()
    assert.equal(globalTree.type, 'html'); assert.equal(globalTree.props.lang, 'ko')
  }
})

test('remote overlay starts after claim, releases busy after parent becomes non-idle, and never starts if idle is lost during claim', async () => {
  for (const loseIdle of [false, true]) {
    let resolveClaim, resolvePrinter
    const busy = [], calls = []
    const h = load('components/remote-key-listener.tsx', {
      '@/lib/printer-utils': { autoConnectPrinter: () => new Promise(resolve => { resolvePrinter = resolve }),
        printRoomInfoReceipt: async () => true },
    }, {
      window: { electronAPI: { cardKey: { available: async () => true,
        issueRemote: async () => { calls.push('card'); return { success: true } } } } },
      fetch: async (_url, options = {}) => {
        if (options.method !== 'POST') return Response.json({ jobs: [{ id: 'job', expiresAt: Date.now() + 600000 }] })
        const { action } = JSON.parse(options.body); calls.push(action)
        if (action === 'claim') return new Promise(resolve => { resolveClaim = resolve })
        return Response.json({ success: true })
      }, setInterval: () => 1, clearInterval() {},
    })
    const props = { idle: true, onBusy: value => {
      busy.push(value); h.render({ ...props, idle: !value }, 'RemoteKeyListener')
    } }
    h.render(props, 'RemoteKeyListener')
    const cleanup = h.effects[0]()
    for (let n = 0; n < 3; n++) await new Promise(resolve => setImmediate(resolve))
    assert.equal(h.render(props, 'RemoteKeyListener'), null)
    assert.deepEqual(busy, [])
    if (loseIdle) h.render({ ...props, idle: false }, 'RemoteKeyListener')
    resolveClaim(Response.json({ envelope: {}, receipt: { roomNumber: 'C201' } }))
    for (let n = 0; n < 3; n++) await new Promise(resolve => setImmediate(resolve))
    if (loseIdle) {
      assert.equal(h.render({ ...props, idle: false }, 'RemoteKeyListener'), null)
      assert.deepEqual(busy, []); assert.deepEqual(calls, ['claim'])
    } else {
      h.render({ ...props, idle: false }, 'RemoteKeyListener')
      assert.equal(h.component('CardProgress').props.remoteRoom, 'C201')
      assert.deepEqual(busy, [true])
      resolvePrinter(true)
      for (let n = 0; n < 3; n++) await new Promise(resolve => setImmediate(resolve))
      assert.deepEqual(busy, [true, false])
      assert.deepEqual(calls, ['claim', 'card', 'printing', 'complete'])
    }
    cleanup()
  }
})

test('cash auto recovery clears only the archived session without asking for an administrator code', async () => {
  let request;
  const saved = JSON.stringify({ isActive: true, method: 'cash', acceptedAmount: 50000, requiredAmount: 30000,
    acceptedBills: [50000], sessionStartTime: 1789147000000, recoveryRequired: '잔돈 반환 확인 필요' });
  const h = await paymentContext(saved, { paymentRecovery: { reportCash: async input => { request = input; return { success: true, archiveId: 'saved-test' }; } } });
  h.localStorage.map.set('device-settings', 'keep');
  assert.equal((await h.value.reportCashRecovery()).success, true);
  assert.equal(request.password, undefined);
  assert.equal(request.expectedRaw, saved);
  assert.equal(h.value.paymentSession.isActive, false);
  assert.equal(h.localStorage.getItem('device-settings'), 'keep');
});
test('cash auto recovery keeps original evidence if native archival fails', async () => {
  const saved = JSON.stringify({ isActive: true, method: 'cash', acceptedAmount: 50000, requiredAmount: 30000,
    acceptedBills: [50000], sessionStartTime: 1789147000000, recoveryRequired: '잔돈 반환 확인 필요' });
  const h = await paymentContext(saved, { paymentRecovery: { reportCash: async () => ({ success: false, error: 'disk unavailable' }) } });
  assert.equal((await h.value.reportCashRecovery()).success, false);
  assert.equal(h.localStorage.getItem('kiosk-payment-recovery-v1'), saved);
  assert.equal(h.value.paymentSession.acceptedAmount, 50000);
});
test('cash recovery panel automatically records and returns home without completing a booking', async () => {
  let timer, records = 0, returned = 0;
  const h = load('components/payment-recovery-panel.tsx', {
    '@/components/admin-keypad': { default: 'AdminKeypad' },
    '@/contexts/payment-context': { usePayment: () => ({ paymentSession: { isActive: true, method: 'cash',
      acceptedAmount: 50000, acceptedBills: [50000], recoveryRequired: '잔돈 반환 확인 필요' },
      storageError: '', reportCashRecovery: async () => { records++; return { success: true }; } }) },
  }, { setTimeout(fn) { timer = fn; return 1; }, clearTimeout() {} });
  h.render({ onResolved: () => returned++ });
  assert(h.visible('결제 기록을 보관')); assert(!h.component('AdminKeypad')); assert(!h.visible('관리자 복구'));
  for (const effect of h.effects) effect();
  timer(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(records, 1); assert.equal(returned, 1);
});
test('payment session persists cash and refuses navigation cancellation or another sale before full refund', async () => {
  const h = await paymentContext(); assert(h.value.startPayment(30000, {}, 'cash'));
  h.value.addBill(10000); assert.equal(await h.value.cancelPayment(), false);
  assert.equal(h.value.startPayment(30000), false); assert.equal(h.value.paymentSession.acceptedAmount, 10000);
  h.value.recordCashReturned(10000); assert.equal(await h.value.cancelPayment(), true);
  assert.equal(h.localStorage.map.size, 0);
});
test('restart preserves cash and pending body, requires recovery, and malformed storage blocks payment', async () => {
  const h = await paymentContext(); h.value.startPayment(30000, {}, 'card'); h.value.setCardInFlight(true);
  const requestId = randomUUID(), booking = { requestId, body: JSON.stringify({ requestId, payment: { method: 'CARD' } }) };
  h.value.savePendingBooking(booking);
  const restored = await paymentContext(h.localStorage.map.get('kiosk-payment-recovery-v1'));
  assert.equal(restored.value.paymentSession.pendingBooking.body, booking.body); assert(restored.value.paymentSession.recoveryRequired);
  assert.equal(restored.value.startPayment(30000), false);
  const malformed = await paymentContext('{bad'); assert(malformed.value.storageError); assert.equal(malformed.value.startPayment(30000), false);
});
test('storage write failure prevents payment start and retains the existing storage error', async () => {
  const h = await paymentContext(); h.localStorage.break();
  assert.equal(h.value.startPayment(10000, {}, 'cash'), false);
  assert.equal(h.localStorage.getItem('kiosk-payment-recovery-v1'), null);
  assert.equal(h.value.paymentSession.isActive, true); assert.equal(h.value.paymentSession.requiredAmount, 10000);
  assert.equal(h.value.paymentSession.recoveryRequired, '결제 기록 저장 오류입니다. 관리자 확인이 필요합니다.');
  assert.equal(h.value.storageError, '결제 기록을 안전하게 저장하지 못했습니다. 관리자에게 문의해주세요.');
  assert.equal(h.value.startPayment(10000), false);
});

test('storage failure when clearing a session preserves its cash evidence and prevents completion', async () => {
  const h = await paymentContext(); h.value.startPayment(30000, {}, 'cash'); h.value.addBill(10000); h.localStorage.break();
  assert.equal(h.value.completePayment(), false); assert.equal(h.value.paymentSession.acceptedAmount, 10000); assert(h.value.storageError);
});

test('admin recovery archives the exact raw snapshot before clearing only its journal', async () => {
  const raw = JSON.stringify({ isActive: true, method: 'cash', acceptedAmount: 0, acceptedBills: [], requiredAmount: 30000,
    sessionStartTime: 123, recoveryRequired: 'Synthetic stop failure' });
  let seen;
  const h = await paymentContext(raw, { paymentRecovery: { archive: async input => {
    seen = input; assert.equal(h.localStorage.getItem('kiosk-payment-recovery-v1'), raw);
    return { success: true, archiveId: 'synthetic-archive' };
  } } });
  h.localStorage.setItem('unrelated-setting', 'keep');
  assert.equal((await h.value.resolveRecovery('operator-test', 'zero_cash', '현금 미투입 취소')).success, true);
  assert.equal(seen.expectedRaw, raw); assert.equal(h.value.paymentSession.isActive, false);
  assert.equal(h.localStorage.getItem('kiosk-payment-recovery-v1'), null);
  assert.equal(h.localStorage.getItem('unrelated-setting'), 'keep');
});

for (const scenario of ['archive-failure', 'lost-response', 'changed-record', 'remove-failure']) {
  test(`admin recovery ${scenario} never clears unresolved evidence`, async () => {
    const raw = JSON.stringify({ isActive: true, acceptedAmount: 10000, acceptedBills: [10000], requiredAmount: 30000 });
    const h = await paymentContext(raw, { paymentRecovery: { archive: async () => {
      if (scenario === 'archive-failure') return { success: false, error: 'Storage failed' };
      if (scenario === 'lost-response') throw Error('IPC lost');
      if (scenario === 'changed-record') h.localStorage.setItem('kiosk-payment-recovery-v1', raw + ' ');
      if (scenario === 'remove-failure') h.localStorage.break();
      return { success: true, archiveId: 'synthetic-archive' };
    } } });
    assert.equal((await h.value.resolveRecovery('operator-test', 'operator_resolved', '관리자 정산 완료')).success, false);
    assert.equal(h.localStorage.getItem('kiosk-payment-recovery-v1'), scenario === 'changed-record' ? raw + ' ' : raw);
    assert.equal(h.value.paymentSession.acceptedAmount, 10000);
  });
}

test('admin recovery duplicate clicks share one archive and corrupted evidence remains verbatim until success', async () => {
  let release, calls = 0;
  const raw = '{malformed-evidence';
  const h = await paymentContext(raw, { paymentRecovery: { archive: () => { calls++; return new Promise(resolve => { release = resolve; }); } } });
  const first = h.value.resolveRecovery('operator-test', 'operator_resolved', '관리자 정산 완료');
  assert.equal((await h.value.resolveRecovery('operator-test', 'operator_resolved', '관리자 정산 완료')).success, false);
  assert.equal(calls, 1); assert.equal(h.localStorage.getItem('kiosk-payment-recovery-v1'), raw);
  release({ success: true, archiveId: 'synthetic-archive' });
  assert.equal((await first).success, true); assert.equal(h.value.storageError, '');
  assert.equal(h.value.paymentSession.isActive, false);
});
test('mismatched approval evidence survives restart and cannot be cleared by navigation cancellation', async () => {
  const h = await paymentContext(); h.value.startPayment(30000, {}, 'card'); h.value.setCardInFlight(true);
  const evidence = { expectedAmount: 30000, payment: { method: 'CARD', provider: 'TOSS_FRONT', front: { amount: 40000, paymentKey: 'test', signature: 'signed-test' } } };
  h.value.requireRecovery('Approval amount mismatch', evidence);
  const restored = await paymentContext(h.localStorage.map.get('kiosk-payment-recovery-v1'));
  assert.equal(JSON.stringify(restored.value.paymentSession.recoveryEvidence), JSON.stringify(evidence));
  assert.equal(await restored.value.cancelPayment(), false); assert.equal(restored.value.startPayment(30000), false);
});
function cashScreen(amount, dispenseResult, acceptor = {}, dispenser = {}, electronAPI = {}, requiredAmount = 30000) {
  const calls = { dispense: [], backends: [], cancelled: 0, complete: 0, recovery: '', returned: 0, polling: 0 };
  const paymentSession = { isActive: true, acceptedAmount: amount, acceptedBills: amount ? [amount] : [], requiredAmount,
    sessionStartTime: 1789147000000, reservationData: { roomNumber: 'C901' }, overpaymentAmount: Math.max(0, amount - requiredAmount) };
  const payment = { paymentSession, startPayment: () => true, addBill() {}, isPaymentComplete: () => amount >= 30000,
    cancelPayment: async () => { calls.cancelled++; return true; }, requireRecovery: message => calls.recovery = message,
    recordCashReturned: value => { calls.returned += value; paymentSession.acceptedAmount -= value; } };
  const h = load('components/payment-screen.tsx', {
    '@/lib/hardware-timeout': load('lib/hardware-timeout.ts', {}, { setTimeout, clearTimeout }).exports,
    '@/contexts/payment-context': { usePayment: () => payment }, '@/components/toss-front-card-payment': { default: 'Front' },
    '@/lib/bill-acceptor-utils': { initializeDevice: async () => true, setEventCallback() {}, setConfig: async () => true, isBillAcceptorConnected: () => true,
      connectBillAcceptor: async () => true, enableAcceptance: async () => true, getBillData: async () => 0x32, getStatus: async () => 0x01, ...acceptor },
    '@/lib/bill-dispenser-utils': { dispenseBillsVerified: async (n, backend) => { calls.dispense.push(n); calls.backends.push(backend); return typeof dispenseResult === 'boolean'
      ? { dispensed: dispenseResult ? n : null, complete: dispenseResult } : dispenseResult; }, connectBillDispenser: async () => true, isBillDispenserConnected: () => true, getDispenserStatus: async () => 0x62, ...dispenser },
    '@/lib/printer-utils': { printReceipt() {} },
  }, { window: { electronAPI }, setTimeout: fn => { fn(); return 1; }, clearInterval() {}, setInterval() { calls.polling++; return 1; } });
  const props = { cardAmount: requiredAmount, cashAmount: requiredAmount, onCancel: () => calls.cancelled++,
    onPaymentComplete: payment => { calls.complete++; calls.payment = payment; }, onUnavailable: message => calls.unavailable = message };
  const render = () => h.render(props);
  render(); h.button(`현금 결제 ${requiredAmount.toLocaleString()}원`).onClick(); render();
  return { ...h, calls, paymentSession, render };
}
for (const [amount, result] of [[10000, false], [15000, true], [5000, true]]) {
  test(`cash cancellation ${amount}/${result} preserves unresolved funds`, async () => {
    const h = cashScreen(amount, result); await h.button('취소').onClick();
    assert(h.calls.recovery); assert.equal(h.calls.cancelled, 0); assert.equal(h.calls.returned, 0);
    if (amount % 10000) assert.deepEqual(h.calls.dispense, []);
  });
}
test('exact cash refund is verified before cancellation and records the returned amount', async () => {
  const h = cashScreen(10000, true); await h.button('취소').onClick();
  assert.deepEqual(h.calls.dispense, [1]); assert.equal(h.calls.returned, 10000); assert.equal(h.calls.cancelled, 2);
});
test('zero cash before any acceptor enable attempt can cancel without a hardware refund', async () => {
  const h = cashScreen(0, false); await h.button('취소').onClick();
  assert.deepEqual(h.calls.dispense, []); assert.equal(h.calls.cancelled, 2); assert.equal(h.calls.recovery, '');
});

for (const action of ['취소', '결제수단 변경']) {
  test(`zero-cash ${action} waits for the in-flight enable acknowledgement before stopping`, async () => {
    let releaseEnable, enabling = false, stops = 0;
    const h = cashScreen(0, false, {
      enableAcceptance: () => { enabling = true; return new Promise(resolve => { releaseEnable = () => { enabling = false; resolve(true); }; }); },
      // The real acceptor has one outstanding OK response slot. A stop sent
      // while enable is pending is rejected locally, not a physical refund failure.
      initializeDevice: async () => { stops++; return !enabling; },
      setConfig: async () => { stops++; return !enabling; },
    });
    h.renderEffects.at(-1)(); // Start the actual cash initialization effect.
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(enabling, true);
    assert.equal(stops, 0, 'cash initialization must not reset or stop before enabling');
    const cancelling = h.button(action).onClick();
    await Promise.resolve();
    assert.equal(stops, 0, 'must drain enable before sending another OK-returning command');
    releaseEnable(); await cancelling;
    assert.equal(h.calls.recovery, ''); assert.deepEqual(h.calls.dispense, []);
    assert.equal(h.calls.polling, 0, 'late enable must not restart cash polling during cancellation');
    if (action === '취소') assert.equal(h.calls.cancelled, 2);
    else { h.render(); assert(h.visible('결제 방법') || h.visible('현금 결제')); }
  });
}

test('cancel during acceptor connection never enables cash acceptance after navigation', async () => {
  let releaseConnection, enables = 0;
  const h = cashScreen(0, false, {
    isBillAcceptorConnected: () => false,
    connectBillAcceptor: () => new Promise(resolve => { releaseConnection = resolve; }),
    enableAcceptance: async () => { enables++; return true; },
  });
  h.renderEffects.at(-1)();
  const cancelling = h.button('취소').onClick();
  await Promise.resolve();
  assert.equal(h.calls.cancelled, 0, 'navigation must wait for initialization to settle');
  releaseConnection(true); await cancelling;
  assert.equal(enables, 0); assert.equal(h.calls.polling, 0);
  assert.equal(h.calls.cancelled, 2); assert.equal(h.calls.recovery, '');
});

test('confirmed zero-cash cancellation does not send a duplicate stop on unmount', async () => {
  let stops = 0;
  const h = cashScreen(0, false, { setConfig: async () => { stops++; return true; } });
  const cleanup = h.renderEffects.at(-1)();
  await Promise.resolve();
  await h.button('취소').onClick();
  const confirmedStops = stops;
  cleanup(); await Promise.resolve();
  assert.equal(stops, confirmedStops);
  assert.equal(h.calls.cancelled, 2); assert.equal(h.calls.recovery, '');
});

test('zero-cash cancellation still blocks when acceptor shutdown is not confirmed', async () => {
  const h = cashScreen(0, false, { initializeDevice: async () => false });
  h.renderEffects.at(-1)(); await new Promise(resolve => setImmediate(resolve));
  await h.button('취소').onClick();
  assert(h.calls.recovery); assert.equal(h.calls.cancelled, 0);
  assert.deepEqual(h.calls.dispense, []);
});

test('cash starts without acceptor or dispenser pre-checks', async () => {
  let enables = 0, prechecks = 0;
  const h = cashScreen(0, false, {
    getStatus: async () => { prechecks++; return 0x0b; },
    initializeDevice: async () => { prechecks++; return false; },
    setConfig: async () => { prechecks++; return false; },
    enableAcceptance: async () => { enables++; return true; },
  }, {
    isBillDispenserConnected: () => { prechecks++; return false; },
    connectBillDispenser: async () => { prechecks++; return false; },
    getDispenserStatus: async () => { prechecks++; return -1; },
  });
  h.renderEffects.at(-1)(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(prechecks, 0); assert.equal(enables, 1); assert.equal(h.calls.polling, 1);
  assert.equal(h.calls.cancelled, 0); assert.equal(h.calls.unavailable, undefined);
  assert.equal(h.calls.recovery, ''); assert.deepEqual(h.calls.dispense, []);
});

for (const [label, available] of [['blocked', () => false], ['hung', () => new Promise(() => {})]]) {
  test(`cash connection and enable do not wait on recovery availability: ${label}`, async () => {
    let connects = 0, enables = 0, availabilityChecks = 0;
    const h = cashScreen(0, false, {
      isBillAcceptorConnected: () => false,
      connectBillAcceptor: async () => { connects++; return true; },
      enableAcceptance: async () => { enables++; return true; },
    }, {}, { cashAvailable: () => { availabilityChecks++; return available(); } });
    h.renderEffects.at(-1)(); await new Promise(resolve => setImmediate(resolve));
    assert.equal(availabilityChecks, 0); assert.equal(connects, 1); assert.equal(enables, 1);
    assert.equal(h.calls.polling, 1); assert.equal(h.calls.recovery, '');
    assert.equal(h.calls.cancelled, 0); assert.equal(h.calls.unavailable, undefined);
  });
}

test('cash acceptor connection failure returns home before accepting money', async () => {
  let enables = 0;
  const h = cashScreen(0, false, {
    isBillAcceptorConnected: () => false,
    connectBillAcceptor: async () => false,
    enableAcceptance: async () => { enables++; return true; },
  });
  h.renderEffects.at(-1)(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(enables, 0); assert.equal(h.calls.polling, 0);
  assert.equal(h.calls.cancelled, 1); assert(h.calls.unavailable);
  assert.equal(h.calls.recovery, ''); assert.deepEqual(h.calls.dispense, []);
});

test('cash enable acknowledgement failure requires recovery', async () => {
  let enables = 0;
  const h = cashScreen(0, false, { enableAcceptance: async () => { enables++; return false; } });
  h.renderEffects.at(-1)(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(enables, 1); assert.equal(h.calls.polling, 0);
  assert.equal(h.calls.cancelled, 0); assert.equal(h.calls.unavailable, undefined);
  assert(h.calls.recovery); assert.deepEqual(h.calls.dispense, []);
});
test('change smaller than one note completes the room and records the whole change as owed without dispensing', async () => {
  const h = cashScreen(35000, true); await h.callbacks[0](35000);
  assert.equal(h.calls.recovery, ''); assert.equal(h.calls.complete, 1); assert.equal(h.calls.returned, 0);
  assert.deepEqual(h.calls.dispense, []);
  assert.deepEqual(JSON.parse(JSON.stringify(h.calls.payment)), { method: 'CASH', changeOwed: 5000, changeUncertain: false });
});
for (const [label, result, owed, uncertain] of [
  ['partial', { dispensed: 2, complete: false }, 20000, false],
  ['unknown', { dispensed: null, complete: false }, 40000, true],
  ['rejected', { dispensed: 0, complete: false }, 40000, false],
  ['complete', { dispensed: 4, complete: true }, 0, false],
]) {
  test(`fully paid room proceeds once with ${label} change and records only confirmed cash`, async () => {
    const incidents = [];
    const h = cashScreen(100000, result, {}, {}, { paymentRecovery: { reportChangeOwed: async input => {
      incidents.push(JSON.parse(JSON.stringify(input))); return { success: true };
    } } }, 60000);
    await h.callbacks[0](100000); await h.callbacks[0](100000); h.render();
    assert.deepEqual(h.calls.dispense, [4]); assert.equal(h.calls.returned, (result.dispensed || 0) * 10000);
    assert.equal(h.calls.complete, 1); assert.equal(h.calls.recovery, '');
    assert.deepEqual(JSON.parse(JSON.stringify(h.calls.payment)), owed
      ? { method: 'CASH', changeOwed: owed, changeUncertain: uncertain } : { method: 'CASH' });
    assert.deepEqual(incidents, owed ? [{ sessionStartTime: 1789147000000, requiredAmount: 60000, receivedAmount: 100000,
      returnedAmount: (result.dispensed || 0) * 10000, changeOwed: owed, changeUncertain: uncertain, roomNumber: 'C901' }] : []);
    if (owed) assert(h.visible(uncertain ? '거스름돈 지급을 확인하지 못했습니다(최대 40,000원)' : `거스름돈 ${owed.toLocaleString()}원을 드리지 못했습니다`));
  });
}
for (const [label, response] of [
  ['refused', [0x24, 0x6e, 0x73, 0x21, 0x02]],
  ['no response', null],
  ['unreadable acknowledgement', [0x24, 0x69, 0, 0x53, 0xbc]],
]) {
  for (const action of ['completion', 'cancellation']) {
    test(`ONEPLUS reset ${label} during ${action} preserves the full unpaid change or refund`, async () => {
      const commands = [], incidents = [], faults = [];
      let onData;
      const ipc = { getHardwareStatus: async () => ({ connected: true }),
        onBillDispenserData: callback => { onData = callback; }, onBillDispenserStatus() {},
        sendToBillDispenser: async command => {
          commands.push(Array.from(command));
          const reply = command[1] === 0x48 ? [0x24, 0x6d, 0x65, 0, 0xd2] : response;
          if (reply) onData({ data: reply });
          return { success: true };
        } };
      const dispenser = load('lib/bill-dispenser-utils.ts', {}, { window: { electronAPI: ipc },
        setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms, 20)), clearTimeout }).exports;
      assert.equal(await dispenser.connectBillDispenser(), true);
      assert.deepEqual(commands, [[0x24, 0x48, 0x49, 0x3f, 0xd0]], 'connecting must not reset or dispense');
      commands.length = 0;
      const h = cashScreen(100000, undefined, {}, dispenser, { reportDeviceFault: key => faults.push(key),
        paymentRecovery: { reportChangeOwed: async input => { incidents.push(JSON.parse(JSON.stringify(input))); return { success: true }; } } }, 60000);
      if (action === 'completion') {
        await h.callbacks[0](100000); await h.callbacks[0](100000); h.render();
        assert.equal(h.calls.complete, 1); assert.equal(h.calls.recovery, '');
        assert.deepEqual(JSON.parse(JSON.stringify(h.calls.payment)), { method: 'CASH', changeOwed: 40000, changeUncertain: false });
        assert.deepEqual(incidents, [{ sessionStartTime: 1789147000000, requiredAmount: 60000, receivedAmount: 100000,
          returnedAmount: 0, changeOwed: 40000, changeUncertain: false, roomNumber: 'C901' }]);
        assert(h.visible('거스름돈 40,000원을 드리지 못했습니다. 객실은 정상 배정됩니다'));
      } else {
        await h.button('취소').onClick();
        assert.equal(h.calls.complete, 0); assert.equal(h.calls.cancelled, 0); assert(h.calls.recovery);
        assert.deepEqual(incidents, []);
      }
      assert.equal(h.calls.returned, 0); assert.equal(h.paymentSession.acceptedAmount, 100000);
      assert.deepEqual(commands, [[0x24, 0x49, 0, 0, 0x49]], 'one reset and zero payout commands');
      assert.deepEqual(faults, ['dispenser']);
    });
  }
}
for (const outcome of ['failed', 'rejected', 'unavailable', 'hung']) {
  test(`change incident reporting ${outcome} cannot block a paid room or repeat payout`, async () => {
    const h = cashScreen(100000, { dispensed: 2, complete: false }, {}, {}, { paymentRecovery: {
      reportChangeOwed: outcome === 'unavailable' ? undefined : async () => {
        if (outcome === 'hung') return new Promise(() => {});
        if (outcome === 'rejected') throw Error('synthetic IPC failure'); return { success: false };
      },
    } }, 60000);
    await h.callbacks[0](100000);
    assert.equal(h.calls.complete, 1); assert.equal(h.calls.recovery, ''); assert.deepEqual(h.calls.dispense, [4]);
  });
}
test('partial cancellation refund records actual payout and retains recovery without assigning a room', async () => {
  const h = cashScreen(50000, { dispensed: 2, complete: false });
  await h.button('취소').onClick();
  assert.equal(h.calls.returned, 20000); assert(h.calls.recovery); assert.equal(h.calls.complete, 0);
  assert.equal(h.calls.cancelled, 0); assert.deepEqual(h.calls.dispense, [5]);
});

test('cash completion and cancellation use bac2400 only when native hardware status declares that backend', async () => {
  for (const cashBackend of ['bac2400', 'oneplus']) {
    for (const action of ['completion', 'cancellation']) {
      const h = cashScreen(100000, true, {}, {}, { getHardwareStatus: async () => ({ connected: true, cashBackend }) }, 60000)
      h.effects[0](); await new Promise(resolve => setImmediate(resolve)); h.render()
      if (action === 'completion') await h.callbacks[0](100000)
      else await h.button('취소').onClick()
      assert.deepEqual(h.calls.backends, [cashBackend]); assert.equal(h.calls.recovery, '')
      assert.equal(h.calls.returned, action === 'completion' ? 40000 : 100000)
    }
  }
});

test('cash context allows booking and completion with recorded change owed and unreturned excess', async () => {
  const h = await paymentContext(); h.value.startPayment(60000, {}, 'cash'); h.value.addBill(50000); h.value.addBill(50000);
  h.value.recordCashReturned(20000);
  const requestId = randomUUID(), payment = { method: 'CASH', changeOwed: 20000, changeUncertain: false };
  assert(h.value.savePendingBooking({ requestId, body: JSON.stringify({ requestId, payment }) }));
  assert.equal(h.value.paymentSession.acceptedAmount, 80000); assert.equal(h.value.completePayment(), true);
  assert.equal(h.localStorage.getItem('kiosk-payment-recovery-v1'), null);
});
for (const stage of ['RESET', 'STOP']) {
  test(`exact cash payment identifies ${stage} failure without booking or refund`, async () => {
    let configCalls = 0;
    const h = cashScreen(30000, true, {
      initializeDevice: async () => stage !== 'RESET',
      setConfig: async () => { configCalls++; return false; },
    });
    await h.callbacks[0](30000);
    assert.match(h.calls.recovery, new RegExp('\\[' + stage + '\\]'));
    assert.equal(configCalls, stage === 'RESET' ? 0 : 1);
    assert.equal(h.calls.complete, 0);
    assert.equal(h.calls.returned, 0);
    assert.deepEqual(h.calls.dispense, []);
  });
}

test('successful exact change is recorded before completing cash payment', async () => {
  const h = cashScreen(40000, true); await h.callbacks[0](40000);
  assert.deepEqual(h.calls.dispense, [1]); assert.equal(h.calls.returned, 10000); assert.equal(h.calls.complete, 1);
});

for (const action of ['completion', 'cancellation']) {
  test(`cash ${action} waits for reset readiness and STOP before booking or returning money`, async () => {
    let ready, stopped, stopCalls = 0;
    const h = cashScreen(30000, true, {
      initializeDevice: () => new Promise(resolve => { ready = resolve; }),
      setConfig: () => { stopCalls++; return new Promise(resolve => { stopped = resolve; }); },
    });
    const pending = action === 'completion' ? h.callbacks[0](30000) : h.button('취소').onClick();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stopCalls, 0); assert.equal(h.calls.complete, 0); assert.equal(h.calls.cancelled, 0);
    assert.deepEqual(h.calls.dispense, []);
    ready(true); await new Promise(resolve => setImmediate(resolve));
    assert.equal(stopCalls, 1); assert.equal(h.calls.complete, 0); assert.deepEqual(h.calls.dispense, []);
    stopped(true); await pending;
    if (action === 'completion') { assert.equal(h.calls.complete, 1); assert.deepEqual(h.calls.dispense, []); }
    else { assert.equal(h.calls.complete, 0); assert.deepEqual(h.calls.dispense, [3]); assert.equal(h.calls.returned, 30000); }
  });
}

async function onsite(stay = 'shortStay', scenario = {}) {
  let idle, responseMode = scenario.responseMode || 'success', release, roomLookupFails = false, roomPayload; const posts = [], collectionPosts = [], intervals = [], timers = [];
  const session = { isActive: false, acceptedAmount: 0, ...scenario.session };
  const observed = { cancelledApprovals: 0, completed: 0 };
  const payment = { paymentSession: session, ready: true, storageError: '',
    startPayment: (_amount, reservationData) => { session.isActive = true; session.reservationData = reservationData; return true; },
    cancelPayment: async () => { if (session.acceptedAmount || session.pendingBooking || session.recoveryRequired) return false; session.isActive = false; return true; },
    completePayment: () => { session.isActive = false; session.pendingBooking = undefined; session.recoveryRequired = undefined; observed.completed++; return true; },
    savePendingBooking: value => { session.pendingBooking = value; return true; }, requireRecovery: value => session.recoveryRequired = value,
  };
  let rooms = ['B901', 'B902'].map(roomCode => ({ roomCode, roomType: 'Standard', building: 'B', floor: 'test', password: 'TEST',
    rates: { shortStay: { card: 30000, cash: 30000 }, overnight: { card: 60000, cash: 60000 } }, stayEnabled: { shortStay: true, overnight: true } }));
  const h = load('components/on-site-reservation.tsx', {
    ...(scenario.preflight ? { '@/lib/on-site-preflight': { checkOnSiteBeforePayment: scenario.preflight } } : {}),
    ...(scenario.cardHelpers ? { '@/lib/check-in-card': scenario.cardHelpers } : {}),
    '@/contexts/payment-context': { usePayment: () => payment }, '@/hooks/use-idle-timer': { useIdleTimer: options => idle = options.onIdle },
    '@/lib/room-utils': { getRoomImagePath: () => '/test.png' }, '@/lib/room-type-order': { sortRoomTypes: types => types.sort() },
    '@/components/payment-screen': { default: 'PaymentScreen' }, '@/components/check-in-complete': { default: 'CheckInComplete' },
    '@/components/kiosk-progress': { KioskProgressScreen: 'Progress', ON_SITE_PROGRESS_STEPS: [] },
  }, { setTimeout: (fn, delay) => { timers.push({ fn, delay }); return timers.length }, clearTimeout() {}, window: { crypto: { randomUUID }, setInterval: fn => { intervals.push(fn); return intervals.length; }, clearInterval() {},
      electronAPI: { tossFront: { cancelPayment: async () => { observed.cancelledApprovals++; return { success: true }; } } } }, alert() {},
    fetch: async (_url, options) => {
      if (_url === '/api/reservation-collection') {
        collectionPosts.push(options.body)
        return scenario.collection ? scenario.collection(options) : Response.json({ status: 'error' }, { status: 503 })
      }
      if (!options?.method) return { ok: !roomLookupFails, status: roomLookupFails ? 503 : 200, json: async () => roomPayload === undefined ? ({ roomsByType: rooms.length ? { Standard: rooms } : {} }) : roomPayload };
      posts.push(options.body);
      if (responseMode === 'lost') throw new Error('Response lost after commit');
      if (responseMode === 'waiting') await new Promise(resolve => release = resolve);
      return { ok: true, status: responseMode === 'pending' ? 202 : 200,
        json: async () => responseMode === 'pending' ? { success: false, pending: true } : responseMode === 'reject' ?
          { success: false, canCancelPayment: true, error: 'Room unavailable' } : { success: true, cardIssue: scenario.cardIssue, data: {
            roomCode: 'B901', password: responseMode === 'missing-key' ? undefined : responseMode === 'empty-key' ? '' : 'SERVER-TEST',
            ...(JSON.parse(options.body).payment?.changeOwed !== undefined ? { payment: JSON.parse(options.body).payment } : {}),
          } } };
    } });
  const render = () => h.render({ location: 'B', onNavigate() {} });
  const settle = async () => { await new Promise(resolve => setImmediate(resolve)); render(); };
  render(); for (const effect of h.effects) effect(); await settle();
  const click = async label => { await h.button(label).onClick(); await settle(); };
  return { ...h, render, settle, click, posts, collectionPosts, session, observed, mode: x => responseMode = x, release: () => release(),
    async recoverHome() { for (const effect of h.renderEffects) effect(); assert.equal(timers.at(-1).delay, 5000); timers.at(-1).fn(); await settle(); },
    async roomList() { await click(stay === 'shortStay' ? '대실 잠시 이용' : '숙박 오늘 입실 · 내일 퇴실'); await click('Standard 선택'); },
    async pay() { await this.roomList(); await click('B901호 선택'); await click('확인하고 결제하기'); },
    async idle() { await idle(); await settle(); }, async emptyRooms() { rooms = []; intervals[0](); await settle(); },
    async endShortStay() { rooms = rooms.map(room => ({ ...room, stayEnabled: { ...room.stayEnabled, shortStay: false } })); intervals[0](); await settle(); },
    async roomLookupFailure(value = true) { roomLookupFails = value; intervals[0](); await settle(); },
    async malformedRooms(value) { roomPayload = value; intervals[0](); await settle(); } };
}

test('new CASH booking submission shows only progress while preserving the accepted 60000 won', async () => {
  const h = await onsite('overnight'); await h.pay(); h.mode('waiting');
  h.session.acceptedAmount = 60000;
  const pending = h.component('PaymentScreen').props.onPaymentComplete({ method: 'CASH', paidAmount: 60000 });
  await h.settle(); const tree = h.render();
  assert.equal(tree.props.role, 'status');
  assert(h.visible('예약을 처리하고 있습니다'));
  assert(h.visible('잠시만 기다려 주세요. 화면을 끄거나 다시 결제하지 마세요.'));
  assert(!h.visible('결제 처리 확인이 필요합니다')); assert(!h.visible('보관 중인 현금'));
  assert(!h.visible('확인 번호')); assert(!h.visible(h.session.pendingBooking.requestId));
  assert(!h.visible('60,000')); assert.equal(h.component('PaymentRecoveryPanel'), undefined);
  assert.equal(h.component('button'), undefined); assert.equal(h.posts.length, 1);
  assert.equal(h.session.acceptedAmount, 60000); assert.equal(h.observed.completed, 0);
  h.release(); await pending; await h.settle();
  assert(h.component('CheckInComplete')); assert.equal(h.observed.completed, 1);
});

test('restored pending CASH booking keeps the recovery screen during automatic query-only confirmation', async () => {
  const booking = { requestId: 'restored-booking', body: JSON.stringify({ requestId: 'restored-booking', payment: { method: 'CASH' } }) };
  const h = await onsite('overnight', { responseMode: 'waiting',
    session: { isActive: true, acceptedAmount: 60000, pendingBooking: booking } });
  assert.equal(h.posts.length, 1); assert.equal(JSON.parse(h.posts[0]).queryOnly, true);
  assert.equal(h.render().props.role, 'alert'); assert(h.visible('결제 처리 확인이 필요합니다'));
  assert(h.visible('보관 중인 현금:')); assert(h.visible('60,000'));
  assert(h.visible('확인 번호:')); assert(h.visible('restored-booking'));
  assert(!h.visible('잠시만 기다려 주세요. 화면을 끄거나 다시 결제하지 마세요.'));
  assert.equal(h.button('처리 결과 확인 중...').disabled, true);
  assert.equal(h.component('PaymentRecoveryPanel').props.disabled, true);
  assert.equal(h.session.pendingBooking, booking); assert.equal(h.observed.completed, 0);
  h.mode('pending'); h.release(); await h.settle();
  assert(h.visible('결제 처리 확인이 필요합니다')); await h.recoverHome();
  assert.equal(h.session.pendingBooking, booking); assert.equal(h.session.acceptedAmount, 60000);
  assert.equal(h.button('숙박 오늘 입실 · 내일 퇴실').disabled, true);
});

test('CASH change owed payment remains in the booking request and completion reservation after card issuance', async () => {
  const outcome = { success: true, settled: true }, issued = []
  const h = await onsite('overnight', { cardIssue: { required: true }, cardHelpers: {
    checkCardBeforePayment: async () => ({ success: true }), issueCheckInCard: async input => { issued.push(input); return outcome },
  } }); await h.pay()
  const payment = { method: 'CASH', changeOwed: 20000, changeUncertain: false }
  await h.component('PaymentScreen').props.onPaymentComplete(payment); await h.settle()
  assert.deepEqual(JSON.parse(h.posts[0]).payment, payment); assert.equal(issued.length, 1); assert.equal(h.observed.completed, 1)
  const reservation = h.component('CheckInComplete').props.reservation
  assert.deepEqual(reservation.payment, payment); assert.deepEqual(reservation.cardDelivery, outcome)
})

test('unresolved payment returns home after five seconds, preserves evidence and permits lookup but not another sale', async () => {
  const h = await onsite(); await h.pay(); h.mode('lost');
  await h.component('PaymentScreen').props.onPaymentComplete({ method: 'CARD', provider: 'TOSS_FRONT', front: { test: true } }); await h.settle();
  const original = h.session.pendingBooking;
  await h.recoverHome();
  assert.equal(h.button('예약 체크인').disabled, undefined);
  assert.equal(h.button('숙박 오늘 입실 · 내일 퇴실').disabled, true);
  assert.equal(h.session.pendingBooking, original); assert(h.session.isActive);
  assert.equal(h.component('PaymentRecoveryPanel').props.customerMode, undefined, 'optional staff reconciliation remains reachable from home');
  h.mode('success'); await h.click('기존 결제 처리 결과 다시 확인');
  assert.deepEqual(JSON.parse(h.posts[1]), { ...JSON.parse(h.posts[0]), queryOnly: true }); assert.equal(h.observed.completed, 1);
});

for (const status of [null, { configured: true, connected: false, authenticated: false }]) {
  test('unavailable card terminal returns home without an approval request: ' + JSON.stringify(status), async () => {
    let requests = 0, cancellations = 0, home = 0;
    const h = load('components/toss-front-card-payment.tsx', {
      '@/contexts/payment-context': { usePayment: () => ({ cancelPayment: async () => { cancellations++; return true }, setCardInFlight() { assert.fail() }, requireRecovery() { assert.fail() } }) },
    }, { window: { electronAPI: { tossFront: { getStatus: async () => status, onStatus() {}, requestPayment: async () => { requests++ } } } } });
    h.render({ requiredAmount: 30000, onUnavailable: () => home++ });
    for (const effect of h.effects) effect();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(requests, 0); assert.equal(cancellations, 1); assert.equal(home, 1);
  });
}
test('missing room original blocks payment before any payment session or booking is created', async () => {
  const h = await onsite('overnight', { cardHelpers: { checkCardBeforePayment: async () => { throw Error('missing original') } } });
  await h.pay(); assert.equal(h.session.isActive, false); assert.equal(h.posts.length, 0);
  assert.equal(h.component('PaymentScreen'), undefined);
  assert(h.button('숙박 오늘 입실 · 내일 퇴실'));
});

test('a failed schedule preflight never opens payment or invokes a card device', async () => {
  let checked = 0;
  const h = await onsite('overnight', { preflight: async () => { checked++; throw Error('예약 시간 충돌'); },
    cardHelpers: { checkCardBeforePayment: async () => assert.fail('hardware before reservation preflight') } });
  await h.pay(); assert.equal(checked, 1); assert.equal(h.session.isActive, false);
  assert.equal(h.posts.length, 0); assert.equal(h.component('PaymentScreen'), undefined);
});

test('reservation preflight fails closed on stale prices, unavailable response and network failure', async () => {
  for (const mode of ['ok', 'price', 'denied', 'offline']) {
    const h = load('lib/on-site-preflight.ts', {}, { fetch: async () => {
      if (mode === 'offline') throw Error('offline');
      return Response.json({ ready: mode !== 'denied', rates: { cash: mode === 'price' ? 60000 : 30000, card: 30000 } }, { status: mode === 'denied' ? 503 : 200 });
    } });
    const check = () => h.exports.checkOnSiteBeforePayment('B901', 'shortStay', { cash: 30000, card: 30000 });
    if (mode === 'ok') await check(); else await assert.rejects(check);
  }
});

for (const outcome of [{ success: true, settled: true }, { success: false, reason: 'timeout', settled: false }]) {
  test(`on-site card delivery ${outcome.success}: pending payment survives dispensing and failures do not cancel a committed booking`, async () => {
    let finish, issued = 0;
    const auth = { required: true, ticket: 'server-only-test' };
    const h = await onsite('overnight', { cardIssue: auth, cardHelpers: {
      checkCardBeforePayment: async () => {}, issueCheckInCard: value => { assert.equal(value, auth); issued++; return new Promise(resolve => finish = resolve) },
    } });
    await h.pay(); const complete = h.component('PaymentScreen').props.onPaymentComplete;
    const pending = complete({ method: 'CASH', paidAmount: 60000 }); await h.settle();
    assert(h.component('CardProgress')); assert(h.session.pendingBooking); assert.equal(h.observed.completed, 0);
    await complete({ method: 'CASH', paidAmount: 60000 }); await h.idle();
    assert.equal(issued, 1); assert.equal(h.posts.length, 1);
    finish(outcome); await pending; await h.settle();
    assert.equal(h.observed.completed, 1); assert.equal(h.observed.cancelledApprovals, 0);
    assert.equal(h.component('CheckInComplete').props.reservation.cardDelivery, outcome);
    if (!outcome.settled) { await h.idle(); assert(h.button('숙박 오늘 입실 · 내일 퇴실')); }
  });
}

test('ended short stay keeps its card visible and blocks selection while lodging remains usable', async () => {
  const h = await onsite();
  assert.equal(h.button('대실 잠시 이용').disabled, false);
  await h.endShortStay();
  assert.equal(h.button('대실 이용불가 · 종료').disabled, true);
  assert.equal(h.button('숙박 오늘 입실 · 내일 퇴실').disabled, false);
});
test('room lookup failure retains the reservation and both stay cards without permitting a sale', async () => {
  const h = await onsite();
  await h.roomLookupFailure();
  assert.equal(h.button('예약 체크인').disabled, undefined);
  assert.equal(h.button('숙박 오늘 입실 · 내일 퇴실').disabled, true);
  assert.equal(h.button('대실 객실 확인 필요').disabled, true);
  assert(h.visible('다시 불러오기'));
});
for (const stay of ['shortStay', 'overnight']) {
  test(`${stay}: room selection back preserves stay type`, async () => { const h = await onsite(stay); await h.roomList(); await h.click('돌아가기'); assert(h.visible('객실 타입을 선택해주세요')); });
  test(`${stay}: empty-room back preserves stay type`, async () => { const h = await onsite(stay); await h.roomList(); await h.emptyRooms(); await h.click('다른 객실 타입 보기'); assert(h.visible('객실 타입을 선택해주세요')); });
}
for (const mode of ['lost', 'pending']) {
  test(`${mode} booking response retains session; retry reuses exact request without new payment`, async () => {
    const h = await onsite(); await h.pay(); h.mode(mode);
    await h.component('PaymentScreen').props.onPaymentComplete({ method: 'CARD', provider: 'TOSS_FRONT', front: { test: true } }); await h.settle();
    assert(h.visible('결제 처리 확인이 필요합니다')); assert(h.session.isActive); assert.equal(h.observed.cancelledApprovals, 0); assert.equal(h.observed.completed, 0);
    await h.idle(); assert(h.visible('결제 처리 확인이 필요합니다')); h.mode('waiting');
    const retry = h.button('기존 결제 처리 결과 다시 확인').onClick(); await h.settle();
    assert.equal(h.render().props.role, 'alert'); assert(h.visible('결제 처리 확인이 필요합니다'));
    assert.equal(h.component('PaymentRecoveryPanel').props.disabled, true);
    h.release(); await retry; await h.settle();
    assert.equal(h.posts.length, 2); assert.deepEqual(JSON.parse(h.posts[1]), { ...JSON.parse(h.posts[0]), queryOnly: true }); assert(h.component('CheckInComplete')); assert.equal(h.observed.completed, 1);
  });
}
test('booking in flight ignores double completion and idle, and only successful response completes', async () => {
  const h = await onsite(); await h.pay(); h.mode('waiting'); const complete = h.component('PaymentScreen').props.onPaymentComplete;
  const pending = complete({ method: 'CARD' }); await h.settle(); await complete({ method: 'CARD' }); await h.idle();
  assert.equal(h.posts.length, 1); assert(h.session.isActive); assert(h.visible('예약을 처리하고 있습니다'));
  assert(!h.visible('결제 처리 확인이 필요합니다'));
  h.release(); await pending; await h.settle(); assert(h.component('CheckInComplete'));
});
test('definitive booking rejection does not automatically cancel a card approval or erase cash evidence', async () => {
  const card = await onsite(); await card.pay(); card.mode('reject'); await card.component('PaymentScreen').props.onPaymentComplete({ method: 'CARD', provider: 'TOSS_FRONT', front: {} });
  assert.equal(card.observed.cancelledApprovals, 0);
  assert(card.session.recoveryRequired);
  const cash = await onsite(); await cash.pay(); cash.session.acceptedAmount = 30000; cash.mode('reject');
  await cash.component('PaymentScreen').props.onPaymentComplete({ method: 'CASH' }); await cash.settle();
  assert.equal(cash.observed.completed, 0); assert.equal(cash.session.acceptedAmount, 30000);
  assert(cash.visible('결제 처리 확인이 필요합니다'));
});
test('lookup connectivity failure uses different wording and never plays reservation-not-found audio', () => {
  const audio = [];
  const h = load('components/reservation-not-found.tsx', { '@/lib/date-utils': { getCurrentDateKST: () => '2026-09-10', formatDateKorean: x => x },
    '@/lib/location-utils': { getLocationTitle: () => 'B' }, '@/lib/audio-utils': { playAudio: key => audio.push(key) }, '@/lib/property-utils': {} },
    { setInterval() {}, clearInterval() {}, setTimeout() {}, clearTimeout() {} });
  h.render({ kioskLocation: 'B', lookupFailed: true, onNavigate() {}, onRecheck() {} }); for (const effect of h.effects) effect();
  assert(h.visible('예약 조회 연결 오류')); assert(!h.visible('다른 날짜에 예약')); assert.deepEqual(audio, []);
});
test('room-pending lookup says the booking exists, skips not-found audio, and returns to the first screen after 30 seconds', () => {
  const audio = [], timers = [], navigated = [];
  const h = load('components/reservation-not-found.tsx', { '@/lib/date-utils': { getCurrentDateKST: () => '2026-09-10', formatDateKorean: x => x },
    '@/lib/location-utils': { getLocationTitle: () => 'B' }, '@/lib/audio-utils': { playAudio: key => audio.push(key) }, '@/lib/property-utils': {} },
    { setInterval() {}, clearInterval() {}, setTimeout(fn, ms) { timers.push({ fn, ms }) }, clearTimeout() {} });
  h.render({ kioskLocation: 'B', roomPending: true, onNavigate: screen => navigated.push(screen), onRecheck() {} }); for (const effect of h.effects) effect();
  assert(h.visible('객실 배정 대기')); assert(h.visible('아직 객실이 배정되지 않았습니다')); assert(h.visible('010-5126-4644'));
  assert(!h.visible('예약 확인 불가')); assert(!h.visible('다른 날짜에 예약')); assert.deepEqual(audio, []);
  // Unattended: no one has to touch the screen for it to go back.
  assert.equal(timers[0].ms, 30000); timers[0].fn(); assert.deepEqual(navigated, ['standby']);
  // A failed lookup never claims the booking exists.
  const failed = load('components/reservation-not-found.tsx', { '@/lib/date-utils': { getCurrentDateKST: () => '2026-09-10', formatDateKorean: x => x },
    '@/lib/location-utils': { getLocationTitle: () => 'B' }, '@/lib/audio-utils': { playAudio() {} }, '@/lib/property-utils': {} },
    { setInterval() {}, clearInterval() {}, setTimeout() {}, clearTimeout() {} });
  failed.render({ kioskLocation: 'B', roomPending: true, lookupFailed: true, onNavigate() {}, onRecheck() {} });
  assert(failed.visible('예약 조회 연결 오류')); assert(!failed.visible('객실 배정 대기'));
});
test('card cancellation PATCH failure keeps proof and retries only the record, never the terminal cancellation', async () => {
  const localStorage = storage(); let physicalCalls = 0, patches = 0;
  const reservationId = `ONSITE-${randomUUID()}`, proof = { paymentKey: 'test', signature: 'test' };
  const h = load('components/card-payment-cancel.tsx', {}, { window: { localStorage, electronAPI: { tossFront: {
    cancelPayment: async () => { physicalCalls++; return { success: true, cancel: { approvalNumber: 'test', cancelProof: proof } }; },
  } } }, fetch: async (_url, options) => options?.method === 'PATCH' ? {
    ok: ++patches > 1, json: async () => ({ success: patches > 1, error: 'Simulated record failure' }),
  } : { ok: true, json: async () => ({ payment: { reservationId, amount: 30000, status: 'claimed', paymentKey: 'test' } }) } });
  let tree = h.render(); for (const effect of h.effects) effect();
  nodes(tree).find(n => n.type === 'input').props.onChange({ target: { value: reservationId } }); h.render();
  await h.button('조회').onClick(); h.render(); await h.button('이 결제 승인취소').onClick(); h.render();
  assert.equal(physicalCalls, 1); assert.equal(patches, 1); assert.equal(h.button('이 결제 승인취소').disabled, true);
  assert(localStorage.map.get('kiosk-pending-card-cancel-v1').includes('cancelProof'));
  await h.button('취소 기록 저장만 다시 시도').onClick(); h.render();
  assert.equal(physicalCalls, 1); assert.equal(patches, 2); assert.equal(localStorage.map.size, 0);
  assert(h.visible('승인취소와 기록 저장이 완료되었습니다'));
});
for (const notApproved of [true, undefined]) {
  test(`terminal cancellation flag ${notApproved}: only authenticated no-approval permits retry`, async () => {
    const busy = [], recoveries = []; let requests = 0;
    const h = load('components/toss-front-card-payment.tsx', {
      '@/contexts/payment-context': { usePayment: () => ({ setCardInFlight: value => { busy.push(value); return true; }, requireRecovery: value => recoveries.push(value) }) },
    }, { window: { electronAPI: { tossFront: {
      getStatus: async () => ({ configured: true, connected: true, authenticated: true }), onStatus() {},
      requestPayment: async () => { requests++; return { success: false, notApproved, error: 'Test cancellation or lost response' }; },
    } } } });
    const props = { requiredAmount: 30000, onComplete() { assert.fail('Unapproved payment cannot complete'); }, onBack() {}, onCancel() {} };
    h.render(props); for (const effect of h.effects) effect(); await new Promise(resolve => setImmediate(resolve)); h.render(props);
    await h.button('카드 결제 다시 시도').onClick(); h.render(props);
    if (notApproved) {
      assert.deepEqual(busy, [true, false]); assert.deepEqual(recoveries, []); assert.equal(h.button('이전 화면').disabled, false);
      await h.button('카드 결제 다시 시도').onClick(); assert.equal(requests, 2);
    } else {
      assert.deepEqual(busy, [true]); assert.equal(recoveries.length, 1); await h.button('카드 결제 다시 시도').onClick(); assert.equal(requests, 1);
    }
  });
}
test('amount mismatch preserves actual approval proof without booking, automatic cancellation, or retry', async () => {
  const recoveries = []; let requests = 0, cancels = 0, completions = 0;
  const approval = { amount: 40000, paymentKey: 'test', signature: 'signed-test' };
  const h = load('components/toss-front-card-payment.tsx', {
    '@/contexts/payment-context': { usePayment: () => ({ setCardInFlight: () => true, requireRecovery: (message, evidence) => recoveries.push({ message, evidence }) }) },
  }, { window: { electronAPI: { tossFront: {
    getStatus: async () => ({ configured: true, connected: true, authenticated: true }), onStatus() {},
    requestPayment: async () => { requests++; return { success: true, payment: approval }; }, cancelPayment: async () => { cancels++; },
  } } } });
  const props = { requiredAmount: 30000, onComplete() { completions++; }, onBack() {}, onCancel() {} };
  h.render(props); for (const effect of h.effects) effect(); await new Promise(resolve => setImmediate(resolve)); h.render(props);
  await h.button('카드 결제 다시 시도').onClick(); h.render(props);
  assert.equal(recoveries.length, 1); assert.equal(recoveries[0].evidence.payment.front, approval); assert.equal(recoveries[0].evidence.expectedAmount, 30000);
  assert.equal(h.button('이전 화면').disabled, true); assert.equal(h.button('결제수단 변경').disabled, true);
  assert.equal(requests, 1); assert.equal(cancels, 0); assert.equal(completions, 0);
});
async function kiosk(scenario = {}) {
  let pending = true, idle; const posts = [], keyHandlers = [], timers = [], commands = [], collections = [], balances = [];
  const session = { isActive: Boolean(scenario.paymentActive), acceptedAmount: 0, ...scenario.session };
  const observed = { completed: 0, canceled: 0, started: 0 };
  const payment = { paymentSession: session, ready: true, storageError: '',
    startPayment: (_amount, data) => {
      if (session.pendingBooking || session.recoveryRequired) return false;
      session.isActive = true; session.reservationData = data; observed.started++; return true;
    },
    cancelPayment: async () => {
      if (session.acceptedAmount || session.cardInFlight || session.pendingBooking || session.recoveryRequired) return false;
      observed.canceled++; session.isActive = false; return true;
    },
    completePayment: () => { observed.completed++; session.isActive = false; delete session.pendingBooking; return true; },
    savePendingBooking: booking => { session.pendingBooking = booking; return true; },
    requireRecovery: () => assert.fail('Collection recording must not report a device fault'),
  };
  const components = ['standby-screen', 'idle-screen', 'reservation-confirm', 'current-location', 'on-site-reservation',
    'reservation-details', 'check-in-complete', 'reservation-not-found', 'reservation-list', 'admin-keypad', 'property-mismatch-dialog', 'property-redirect-dialog'];
  const deps = Object.fromEntries([...components, 'kiosk-ai-assistant'].map(name => ['@/components/' + name, { default: name }]));
  Object.assign(deps, {
    ...(scenario.cardHelpers ? { '@/lib/check-in-card': scenario.cardHelpers } : {}),
    'next/navigation': { useRouter: () => ({}) }, '@/lib/location-utils': { getKioskLocation: () => 'B' },
    '@/lib/audio-utils': { stopAllAudio() {}, pauseBGM() {}, resumeBGM() {} }, '@/components/print-queue-listener': { PrintQueueListener: 'PrintQueue' },
    '@/lib/property-utils': { getKioskPropertyId: () => 'property3', getPropertyDisplayName: x => x, propertyUsesElectron: () => true },
    '@/contexts/payment-context': { usePayment: () => payment },
    '@/components/payment-screen': { default: 'PaymentScreen' },
    '@/hooks/use-idle-timer': { useIdleTimer: options => { idle = options } },
    '@/lib/hardware-timeout': { hardwareCallWithin: async call => { try { return await call() } catch { return null } } },
    '@/contexts/admin-context': { useAdmin: () => ({ authenticating: false, authenticate: scenario.authenticate || (async () => false), lock() {} }) },
    '@/lib/reservation-qr': load('lib/reservation-qr.ts').exports, '@/components/kiosk-progress': { KioskProgressScreen: 'Progress', RESERVATION_PROGRESS_STEPS: [] },
    '@/lib/kiosk-scope': { buildingRestrictionMessage: () => 'B only' },
    '@/lib/kiosk-operator-shortcuts': load('lib/kiosk-operator-shortcuts.ts').exports,
  });
  const h = load('components/kiosk-layout.tsx', deps, { Date: scenario.clock || Date, AbortSignal: scenario.abortSignal || AbortSignal,
    alert() {}, setTimeout(fn, ms) { if (ms === 2000) { scenario.tick?.(ms); fn(); return 0 } timers.push({ fn, ms }); return timers.length }, clearTimeout() {}, window: { crypto: { randomUUID }, location: { search: scenario.search || '' }, addEventListener(type, fn) { if (type === 'keydown') keyHandlers.push(fn); }, removeEventListener() {}, electronAPI: { getHardwareStatus: scenario.hardware || (async () => ({ cashBackend: 'oneplus' })), send: command => commands.push(command), tossFront: { scanReservationQr: scenario.scan || (async () => ({success: true, value: 'AGAIN:RESERVATION:QA-ONLY'})) } } }, document: { body: { classList: { add() {}, remove() {} } } },
    fetch: async (url, options) => {
      if (url === '/api/kiosk-config') return { ok: true, json: async () => ({ property: 'property3', building: 'B' }) };
      if (url.startsWith('/api/reservations')) return scenario.lookup ? scenario.lookup(url, options) : { ok: true, json: async () => ({ reservations: [{ reservationId: 'QA-ONLY', roomNumber: 'B901', guestName: 'QA', roomType: 'Test', price: '30000', checkInDate: '2026-09-10', checkOutDate: '2026-09-11', password: '' }] }) };
      if (url.startsWith('/api/reservation-balance')) { balances.push(url); return scenario.balance ? scenario.balance(url, options) : Response.json({ configured: false }); }
      if (url === '/api/reservation-collection') {
        collections.push(options.body);
        return scenario.collection ? scenario.collection(options) : Response.json({ status: 'error' }, { status: 503 });
      }
      posts.push(options.body); return { ok: true, status: pending ? 202 : 200, json: async () => ({ success: !pending, pending, cardIssue: pending ? undefined : scenario.cardIssue, data: { roomNumber: scenario.roomNumber || 'B901', password: 'TEST' } }) };
    } });
  const render = () => h.render({ onChangeMode: scenario.onChangeMode || (() => {}) }); const settle = async () => { await new Promise(resolve => setImmediate(resolve)); render(); };
  render(); for (const effect of h.effects) effect(); await settle();
  const navigate = h.component('on-site-reservation')?.props.onNavigate;
  if (!scenario.search) { await navigate('reservationConfirm'); await settle(); } // overlay popups open on reservationConfirm
  return { ...h, settle, render, navigate, posts, keyHandlers, timers, commands, session, payment, observed, collections, balances,
    idle: () => idle, confirmCheckIn: () => pending = false };
}
const payableBalance = () => Response.json({ configured: true, payable: true, price: 40000, remaining: 30000, collected: 10000 })
async function collectionKiosk(scenario = {}) {
  const h = await kiosk({ balance: payableBalance, ...scenario })
  await h.component('reservation-confirm').props.onCheckReservation('QA')
  await h.settle()
  await h.component('reservation-details').props.onCheckIn()
  await h.settle()
  return h
}
function returnHomeOnError(h) {
  const effect = h.renderEffects.find(effect => effect.toString().includes('const paymentFailed'))
  assert(effect); effect()
  assert.equal(h.timers.at(-1).ms, 5000)
  h.timers.at(-1).fn(); h.render()
  assert(h.component('on-site-reservation'))
}
test('extra charges are itemized and direct or platform reservations pay only the full remaining balance', async () => {
  for (const bookingPlatform of ['직접예약', '네이버', '야놀자']) {
    const charges = [{ item: '바베큐', amount: 30000 }, { item: '인원추가', amount: 10000 }]
    const due = bookingPlatform === '직접예약' ? 140000 : 40000, remaining = due - 10000
    const h = await collectionKiosk({
      lookup: async () => Response.json({ reservations: [{ reservationId: 'QA-ONLY', roomNumber: 'B901', guestName: 'QA', bookingPlatform }] }),
      balance: async () => Response.json({ configured: true, payable: true, price: 100000, due, charges, collected: 10000, remaining }),
      collection: async () => Response.json({ status: 'recorded', reservationId: 'QA-ONLY' }),
    })
    const summary = nodes(h.render()).find(node => node.props?.['aria-label'] === '추가요금 내역')
    assert(summary)
    assert(text(summary).includes('바베큐 30,000 원'))
    assert(text(summary).includes('인원추가 10,000 원'))
    assert(text(summary).includes(`결제할 금액 ${remaining.toLocaleString()} 원`))
    const payment = h.component('PaymentScreen').props
    assert.equal(payment.title, '추가요금 결제')
    assert.equal(payment.cardAmount, remaining); assert.equal(payment.cashAmount, remaining)
    h.confirmCheckIn()
    await payment.onPaymentComplete({ method: 'CASH' }); await h.settle()
    assert.equal(h.collections.length, 1)
    const body = JSON.parse(h.collections[0])
    assert.equal(body.amount, remaining); assert.equal(body.expectedCollected, 10000)
    assert.equal(h.posts.length, 1); assert.equal(h.observed.completed, 1)
  }
})

test('legacy and empty charges keep the existing payment screen', async () => {
  for (const extra of [{}, { charges: [] }]) {
    const h = await collectionKiosk({ balance: async () => Response.json({
      configured: true, payable: true, price: 40000, collected: 10000, remaining: 30000, ...extra,
    }) })
    assert(!h.visible('추가요금 내역'))
    assert.equal(h.component('PaymentScreen').props.title, '남은 금액 결제')
    assert.equal(h.component('PaymentScreen').props.cardAmount, 30000)
  }
})

test('collection recording shows the existing spinner and a short wait message', async () => {
  let finish
  const h = await collectionKiosk({ collection: () => new Promise(resolve => { finish = resolve }) })
  const completing = h.component('PaymentScreen').props.onPaymentComplete({ method: 'CASH' })
  await h.settle()
  const status = nodes(h.render()).find(node => node.props?.role === 'status')
  assert(status); assert.equal(text(status).trim(), '잠시만 기다려 주세요')
  assert(nodes(status).some(node => node.props?.className?.includes('animate-spin')))
  assert(!h.visible('다시 결제')); assert(!h.visible('결제를 기록'))
  finish(Response.json({ status: 'recorded', reservationId: 'QA-ONLY' }))
  await completing
})

const collectionCardPayment = {
  method: 'CARD', provider: 'TOSS_FRONT',
  front: { paymentKey: 'synthetic-collection-approval', paymentMethod: 'CARD', amount: 30000,
    tax: 2727, supplyValue: 27273, approvalNumber: 'QA-123456', timestamp: 1792458000000,
    installment: 0, issuerName: '테스트카드', maskedCardNumber: '1234-****-****-5678', tid: 'QA-TID',
    signature: 'synthetic-proof-only' },
}
const collectionCardReceipt = {
  provider: 'TOSS_FRONT', amount: 30000, tax: 2727, supplyValue: 27273,
  approvalNumber: 'QA-123456', timestamp: 1792458000000, installment: 0,
  issuerName: '테스트카드', maskedCardNumber: '1234-****-****-5678', tid: 'QA-TID',
}

async function collectionCompletion(scenario = {}) {
  const printed = [], timers = [], exits = []
  const h = await collectionKiosk({
    collection: async () => Response.json({ status: 'recorded', reservationId: 'QA-ONLY' }),
    ...scenario,
  })
  if (!scenario.pendingCheckIn) h.confirmCheckIn()
  await h.component('PaymentScreen').props.onPaymentComplete(scenario.payment || collectionCardPayment)
  await h.settle()
  if (scenario.pendingCheckIn) {
    assert.equal(h.component('check-in-complete'), undefined)
    h.confirmCheckIn()
    await h.button('이 예약의 체크인 처리 결과 다시 확인').onClick()
    await h.settle()
  }
  const complete = h.component('check-in-complete')
  assert(complete, 'paid check-in must reach completion')
  const props = { ...complete.props, onNavigate: screen => exits.push(screen) }
  const view = load('components/check-in-complete.tsx', {
    'next/image': { default: 'img' }, '@/lib/location-utils': { getBuildingZoomImagePath: () => '/test.png' },
    '@/lib/printer-utils-unified': { printReceipt: async data => {
      printed.push(data)
      if (scenario.printResult === 'throw') throw Error('synthetic printer failure')
      return scenario.printResult !== false
    } },
    '@/lib/audio-utils': { stopAllAudio() {} }, '@/hooks/use-idle-timer': { useIdleTimer() {} },
    '@/lib/property-utils': { getKioskPropertyId: () => 'property1', propertyUsesElectron: () => true },
  }, { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length }, clearTimeout() {},
    setInterval: () => 1, clearInterval() {}, window: { electronAPI: { send: command => exits.push(command) } } })
  view.render(props); view.effects[1]()
  const printTimer = timers.find(timer => timer.ms === 1000)
  assert(printTimer, 'normal-mode completion must schedule auto print')
  printTimer.fn()
  await new Promise(resolve => setImmediate(resolve)); view.render(props)
  assert.equal(printed.length, 1)
  return { h, view, props, printed, timers, exits }
}

for (const mode of ['normal', 'pending-check-in', 'collection-unrecorded']) {
  test(`card collection ${mode} passes approval and amount through completion to printReceipt`, async () => {
    const { h, props, printed } = await collectionCompletion({
      roomNumber: 'C201',
      pendingCheckIn: mode === 'pending-check-in',
      ...(mode === 'collection-unrecorded' ? { collection: async () => Response.json({ status: 'error' }, { status: 503 }) } : {}),
    })
    assert.equal(Boolean(props.isPopupMode), false)
    assert.deepEqual(JSON.parse(JSON.stringify(printed[0].paymentReceipt)), collectionCardReceipt)
    assert.equal(printed[0].roomNumber, 'C201')
    if (mode === 'collection-unrecorded') assert.equal(h.session.pendingBooking.kind, 'collection')
  })
}

test('cash collection normal keeps change owed and prints no card receipt', async () => {
  for (const changeOwed of [undefined, 2000]) {
    const { view, props, printed } = await collectionCompletion({
      payment: { method: 'CASH', ...(changeOwed === undefined ? {} : { changeOwed, changeUncertain: true }) },
    })
    assert.equal(props.reservation.paymentReceipt, null)
    assert.equal(printed[0].paymentReceipt, null)
    assert.equal(printed[0].changeOwed, changeOwed)
    if (changeOwed) {
      assert.equal(props.reservation.payment.changeUncertain, true)
      assert(view.visible('미지급 거스름돈 2,000원'))
    }
  }
})

for (const printResult of [false, 'throw']) {
  test(`collection normal print failure ${printResult} returns without another payment or card issue`, async () => {
    let issues = 0
    const { h, view, timers, exits } = await collectionCompletion({
      printResult, cardIssue: { required: true, ticket: 'synthetic-card-ticket' },
      cardHelpers: { checkCardBeforePayment: async () => {}, issueCheckInCard: async () => { issues++; return { success: true, settled: true } } },
    })
    assert(view.visible('화면의 객실 정보를 확인해 주세요'))
    assert.equal(issues, 1); assert.equal(h.collections.length, 1); assert.equal(h.posts.length, 1)
    timers.find(timer => timer.ms === 25000).fn()
    assert.deepEqual(exits, ['standby'])
  })
}

test('6. three failed collections preserve the same evidence and still check in without another card preflight or device fault', async () => {
  for (const method of ['CASH', 'CARD']) {
    let checks = 0
    const h = await collectionKiosk({ cardHelpers: {
      checkCardBeforePayment: async () => { checks++ }, issueCheckInCard: async () => undefined,
    } })
    assert.equal(h.component('PaymentScreen').props.cardAmount, 30000)
    assert.equal(h.component('PaymentScreen').props.cashAmount, 30000)
    assert.equal(h.posts.length, 0)
    h.confirmCheckIn()
    const payment = method === 'CASH' ? { method } :
      { method, provider: 'TOSS_FRONT', front: { paymentKey: 'approved-test-key', timestamp: 1792458000000 } }
    await h.component('PaymentScreen').props.onPaymentComplete(payment); await h.settle()
    assert.equal(h.collections.length, 3); assert.equal(new Set(h.collections).size, 1)
    assert.equal(h.posts.length, 1); assert.equal(checks, 1); assert.equal(h.balances.length, 1)
    assert(h.component('check-in-complete'))
    assert.equal(h.observed.completed, 0)
    const pending = h.session.pendingBooking, payload = JSON.parse(pending.body)
    assert.equal(pending.kind, 'collection'); assert.equal(pending.lastStatus, 'error')
    assert.equal(payload.reservationId, 'QA-ONLY'); assert.equal(payload.expectedCollected, 10000); assert.equal(payload.amount, 30000)
    if (method === 'CASH') assert.match(payload.requestId, /^cash-[0-9a-f-]{36}$/)
    else { assert.equal(payload.requestId, payment.front.paymentKey); assert.equal(payload.paidAt, new Date(payment.front.timestamp).toISOString()) }
    await h.component('check-in-complete').props.onNavigate('idle'); await h.settle()
    assert(h.component('on-site-reservation')); assert.equal(h.session.pendingBooking, pending)
  }
})
test('collection recorded or duplicate clears the lock before check-in; amount_mismatch is not retried', async () => {
  for (const status of ['recorded', 'duplicate', 'amount_mismatch']) {
    const h = await collectionKiosk({ collection: async () => Response.json({ status, reservationId: 'QA-ONLY' },
      { status: status === 'amount_mismatch' ? 400 : 200 }) })
    h.confirmCheckIn()
    await h.component('PaymentScreen').props.onPaymentComplete({ method: 'CASH' }); await h.settle()
    assert.equal(h.collections.length, 1); assert.equal(h.posts.length, 1)
    assert.equal(h.observed.completed, status === 'amount_mismatch' ? 0 : 1)
    assert.equal(Boolean(h.session.pendingBooking), status === 'amount_mismatch')
  }
})
test('card collection payload uses normalized seconds/ms and clamps old or far-future approval times', async () => {
  const now = Date.parse('2026-10-20T01:00:00.000Z')
  class Clock extends Date { static now() { return now } }
  for (const timestamp of [now / 1000, now, Date.UTC(2019, 0, 1), now + 2 * 86400000]) {
    const h = await collectionKiosk({ clock: Clock })
    await h.component('PaymentScreen').props.onPaymentComplete({ method: 'CARD', provider: 'TOSS_FRONT',
      front: { paymentKey: 'approved-test-key', timestamp } })
    await h.settle()
    assert.equal(JSON.parse(h.collections[0]).paidAt, new Date(now).toISOString())
    assert.equal(new Set(h.collections).size, 1)
    assert.equal(h.posts.length, 1)
  }
})
test('collection retries including delays stop at 30 seconds and bound the final call to six seconds', async () => {
  let now = 0, lastTimeout = 0; const deadlines = []
  class Clock extends Date { static now() { return now } }
  const h = await collectionKiosk({ clock: Clock, tick: ms => { now += ms },
    abortSignal: { timeout: ms => { lastTimeout = ms; return AbortSignal.timeout(ms) } },
    collection: async () => { deadlines.push(lastTimeout); now += lastTimeout; throw new Error('Timed out') },
  })
  await h.component('PaymentScreen').props.onPaymentComplete({ method: 'CASH' }); await h.settle()
  assert.deepEqual(deadlines, [10000, 10000, 6000]); assert.equal(now, 30000)
  assert.equal(h.posts.length, 1); assert.equal(h.session.pendingBooking.kind, 'collection')
})
test('7. restored collection never creates a booking or issues a card; duplicate clears it and failure permits auto archive', async () => {
  for (const status of ['duplicate', 'error', 'amount_mismatch']) {
    const requestId = 'cash-10000000-0000-4000-a000-000000000001'
    const booking = { kind: 'collection', requestId, lastStatus: status === 'amount_mismatch' ? status : undefined,
      body: JSON.stringify({ requestId, reservationId: 'QA-ONLY', amount: 30000, payment: { method: 'CASH' } }) }
    const h = await onsite('overnight', { session: { isActive: true, pendingBooking: booking },
      collection: async () => Response.json({ status, reservationId: 'QA-ONLY' }, { status: status === 'error' ? 503 : 200 }),
      cardHelpers: { issueCheckInCard: async () => assert.fail('Restored collection must not dispense a card') },
    })
    assert.equal(h.posts.length, 0)
    assert.equal(h.collectionPosts.length, status === 'amount_mismatch' ? 0 : 1)
    assert.equal(h.component('CheckInComplete'), undefined)
    assert.equal(h.observed.completed, status === 'duplicate' ? 1 : 0)
    if (status !== 'duplicate') {
      assert.equal(h.session.pendingBooking.lastStatus, status)
      assert.equal(h.component('PaymentRecoveryPanel').props.allowPending, true)
      assert(h.visible('결제는 완료되었으나 수금 기록을 확인하지 못했습니다.'))
    }
  }
})
test('10. empty idle payment cancels at 60s; accepted cash or card in flight never auto-refunds', async () => {
  for (const patch of [{}, { acceptedAmount: 10000 }, { cardInFlight: true }]) {
    const h = await collectionKiosk()
    Object.assign(h.session, patch); h.render()
    assert.equal(h.idle().enabled, true); assert.equal(h.idle().idleTime, 60000)
    await h.idle().onIdle(); await h.settle()
    const canCancel = !patch.acceptedAmount && !patch.cardInFlight
    assert.equal(Boolean(h.component('on-site-reservation')), canCancel)
    assert.equal(h.observed.canceled, canCancel ? 1 : 0)
    assert.equal(h.collections.length, 0); assert.equal(h.posts.length, 0)
  }
})
test('10. recovery, storage failure and unavailable payment each return home after five seconds', async () => {
  for (const reason of ['recovery', 'storage', 'unavailable']) {
    const h = await collectionKiosk()
    if (reason === 'recovery') h.session.recoveryRequired = 'Synthetic uncertain payment'
    if (reason === 'storage') h.payment.storageError = 'Synthetic storage failure'
    if (reason === 'unavailable') h.component('PaymentScreen').props.onUnavailable('Synthetic unavailable terminal')
    h.render(); returnHomeOnError(h)
    assert.equal(h.observed.completed, 0); assert.equal(h.collections.length, 0); assert.equal(h.posts.length, 0)
  }
})
test('collection back navigation requires successful cancellation, and failed evidence storage never submits', async () => {
  const h = await collectionKiosk()
  h.session.acceptedAmount = 10000
  await h.component('PaymentScreen').props.onCancel(); await h.settle()
  assert(h.component('PaymentScreen')); assert.equal(h.observed.canceled, 0)
  h.payment.savePendingBooking = () => { h.payment.storageError = 'disk full'; return false }
  h.render()
  await h.component('PaymentScreen').props.onPaymentComplete({ method: 'CASH' }); await h.settle()
  assert.equal(h.collections.length, 0); assert.equal(h.posts.length, 0); assert.equal(h.observed.completed, 0)
  returnHomeOnError(h)
})
test('10. failed direct balance and unresolved payment block collection and check-in then return home', async () => {
  for (const failure of ['offline', 'local-claim-read-failed', 'unresolved']) {
    const h = await collectionKiosk({
      lookup: async () => Response.json({ reservations: [{ reservationId: 'QA-ONLY', roomNumber: 'B901', guestName: 'QA', bookingPlatform: '전화예약' }] }),
      balance: async () => {
        if (failure === 'offline') throw new Error('offline')
        if (failure === 'local-claim-read-failed') return Response.json({ error: 'Synthetic claim lookup failed' }, { status: 503 })
        return Response.json({ configured: true, payable: false, remaining: 30000, collected: 0, price: 30000, reason: 'kiosk_payment_unresolved' })
      },
    })
    assert.equal(h.component('PaymentScreen'), undefined)
    assert.equal(h.posts.length, 0); assert.equal(h.observed.started, 0)
    returnHomeOnError(h)
  }
})
test('disabled settings and failed platform balance retain legacy check-in; unavailable hardware permits only card', async () => {
  for (const balance of [async () => Response.json({ configured: false }), async () => { throw new Error('offline') }]) {
    const h = await collectionKiosk({ balance })
    assert.equal(h.posts.length, 1); assert.equal(h.component('PaymentScreen'), undefined)
  }
  for (const bookingPlatform of ['직접예약', '전화예약', '현장예약']) {
    const legacy = await collectionKiosk({
      lookup: async () => Response.json({ reservations: [{ reservationId: 'QA-ONLY', roomNumber: 'B901', guestName: 'QA', bookingPlatform }] }),
      balance: async () => Response.json({ configured: false }),
    })
    assert.equal(legacy.posts.length, 1)
    assert.equal(legacy.component('PaymentScreen'), undefined)
    assert.equal(legacy.observed.started, 0)
  }
  const h = await collectionKiosk({ hardware: async () => { throw new Error('hardware offline') } })
  assert.equal(h.component('PaymentScreen').props.cashAmount, 0)
  await h.component('PaymentScreen').props.onCancel(); await h.settle()
  assert(h.component('on-site-reservation'), 'onCancel must bypass the stale active payment closure')
})
test('11. pending collection survives reload and blocks every new payment session; malformed metadata stays locked', async () => {
  const requestId = 'cash-10000000-0000-4000-a000-000000000001'
  const booking = { kind: 'collection', lastStatus: 'in_progress', requestId, body: JSON.stringify({ requestId, reservationId: 'QA-ONLY' }) }
  const h = await paymentContext()
  assert(h.value.startPayment(30000))
  assert(h.value.savePendingBooking(booking))
  assert.equal(h.value.startPayment(30000, { reservationId: 'OTHER' }), false)
  const saved = h.localStorage.getItem('kiosk-payment-recovery-v1')
  const restored = await paymentContext(saved)
  assert.equal(restored.value.paymentSession.pendingBooking.kind, 'collection')
  assert.equal(restored.value.startPayment(30000, { reservationId: 'OTHER' }), false)
  for (const changes of [{ kind: 'unknown' }, { lastStatus: 'x'.repeat(41) }, { lastStatus: 42 }]) {
    const invalid = JSON.parse(saved); Object.assign(invalid.pendingBooking, changes)
    const corrupt = await paymentContext(JSON.stringify(invalid))
    assert(corrupt.value.storageError); assert.equal(corrupt.value.startPayment(30000), false)
  }
})
test('unconfirmed check-in returns to the customer home after five seconds without exposing a key', async () => {
  const h = await kiosk();
  await h.component('reservation-confirm').props.onCheckReservation('QA-ONLY'); await h.settle();
  assert.equal(await h.component('reservation-details').props.onCheckIn(), false); await h.settle();
  const recoveryEffect = h.renderEffects.find(effect => effect.toString().includes('setReservationData(null)'));
  assert(recoveryEffect); recoveryEffect();
  const timeouts = h.timers.filter(value => value.ms === 5000);
  assert(timeouts.length); for (const timeout of timeouts) timeout.fn(); h.render();
  assert(h.component('on-site-reservation') || h.commands.includes('close-popup'));
  assert.equal(h.component('check-in-complete'), undefined);
});
test('reservation card issue waits for committed response, protects navigation, and preserves confirmed check-in on card failure', async () => {
  let finish, issued = 0;
  const h = await kiosk({ cardIssue: { required: true, ticket: 'committed' }, cardHelpers: {
    checkCardBeforePayment: async () => {}, issueCheckInCard: async authorization => {
      if (!authorization) return; issued++; return new Promise(resolve => finish = resolve);
    },
  } });
  await h.component('reservation-confirm').props.onCheckReservation('QA'); await h.settle();
  await h.component('reservation-details').props.onCheckIn(); await h.settle(); assert.equal(issued, 0);
  h.confirmCheckIn(); const pending = h.component('reservation-details').props.onCheckIn(); await h.settle();
  assert(h.component('CardProgress')); await h.navigate('idle'); await h.settle(); assert(h.component('reservation-details'));
  finish({ success: false, reason: 'timeout', settled: false }); await pending; await h.settle();
  assert.equal(h.component('check-in-complete').props.reservation.cardDelivery.success, false);
  await h.component('check-in-complete').props.onNavigate('idle'); await h.settle(); assert(h.component('on-site-reservation')); assert.equal(issued, 1);
});

test('existing reservation check-in 202 retains its screen and keys stay hidden until confirmed success', async () => {
  const h = await kiosk();
  await h.component('reservation-confirm').props.onCheckReservation('QA-ONLY'); await h.settle();
  assert.equal(await h.component('reservation-details').props.onCheckIn(), false); await h.settle();
  assert.equal(h.component('reservation-details').props.revealedInfo.password, ''); assert.equal(h.component('check-in-complete'), undefined);
  await h.component('reservation-details').props.onNavigate('idle'); await h.settle(); assert(h.component('reservation-details'));
  h.confirmCheckIn(); await h.button('이 예약의 체크인 처리 결과 다시 확인').onClick(); await h.settle();
  assert(h.component('check-in-complete')); assert.equal(h.posts[0], h.posts[1]);
});
test('inactive-looking persisted card evidence is corruption, not permission for a new sale', async () => {
  const saved = { isActive: false, acceptedAmount: 0, requiredAmount: 30000, acceptedBills: [], sessionStartTime: 0, overpaymentAmount: 0, cardInFlight: true };
  const h = await paymentContext(JSON.stringify(saved)); assert(h.value.storageError); assert.equal(h.value.startPayment(30000), false);
});
test('QR scan holds navigation and shares the synchronous duplicate guard with name lookup', async () => {
  let scanCalls = 0, release;
  const h = await kiosk({ scan: () => { scanCalls++; return new Promise(resolve => release = () => resolve({ success: true, value: 'AGAIN:RESERVATION:QA-ONLY' })); } });
  const scan = h.component('reservation-confirm').props.onScanReservationQr;
  const pending = scan(); await h.settle();
  void scan(); await h.navigate('idle'); await h.settle();
  assert.equal(scanCalls, 1); assert(h.component('reservation-confirm'));
  release(); await pending; await h.settle(); assert(h.component('reservation-details'));
});
test('room-type refresh failure hides stale sale choices until lookup succeeds again', async () => {
  const h = await onsite(); await h.click('대실 잠시 이용'); await h.roomLookupFailure();
  assert(h.visible('객실 정보를 불러오지 못했습니다')); assert(!h.visible('이 객실 선택'));
  await h.roomLookupFailure(false); assert(h.visible('객실 타입을 선택해주세요'));
});

test('on-site selection never stores or sends a pre-payment room password; completion uses only server data', async () => {
  const h = await onsite(); await h.pay();
  assert.equal(Object.hasOwn(h.session.reservationData, 'password'), false);
  await h.component('PaymentScreen').props.onPaymentComplete({ method: 'CASH' }); await h.settle();
  assert.equal(Object.hasOwn(JSON.parse(h.posts[0]), 'password'), false);
  assert.equal(h.component('CheckInComplete').props.revealedInfo.password, 'SERVER-TEST');
});
test('missing completion key field keeps pending evidence; explicit empty server key remains a confirmed reservation', async () => {
  const h = await onsite(); await h.pay(); h.mode('missing-key');
  await h.component('PaymentScreen').props.onPaymentComplete({ method: 'CARD' }); await h.settle();
  assert(h.session.pendingBooking); assert(h.session.recoveryRequired); assert.equal(h.observed.completed, 0);
  assert.equal(h.component('CheckInComplete'), undefined); assert.equal(h.observed.cancelledApprovals, 0);
  h.mode('empty-key'); await h.click('기존 결제 처리 결과 다시 확인');
  assert.equal(h.observed.completed, 1); assert.equal(h.component('CheckInComplete').props.revealedInfo.password, '');
});
test('invalid price or cash-return amount cannot create or rewrite a monetary session', async () => {
  const h = await paymentContext();
  for (const amount of [NaN, Infinity, -1, 0, 1.5]) assert.equal(h.value.startPayment(amount), false, String(amount));
  assert(h.value.startPayment(30000)); h.value.addBill(10000);
  for (const amount of [NaN, Infinity, -10000, 0, 10001, 1.5]) {
    h.value.recordCashReturned(amount); assert.equal(h.value.paymentSession.acceptedAmount, 10000, String(amount));
  }
});
test('name lookup ignores blank input and encodes Unicode and query punctuation without widening search', async () => {
  const urls = [];
  const h = await kiosk({ lookup: async (url, options) => { urls.push(url); assert(options.signal); return { ok: true, json: async () => ({ reservations: [] }) }; } });
  const find = h.component('reservation-confirm').props.onCheckReservation;
  await find('  '); assert.equal(urls.length, 0);
  await find('테스트 &searchAll=true'); await h.settle();
  const url = new URL(urls[0], 'http://test.invalid');
  assert.equal(url.searchParams.get('name'), '테스트 &searchAll=true'); assert.equal(url.searchParams.get('searchAll'), null);
  assert.equal(h.component('reservation-not-found').props.lookupFailed, false);
});
test('name and QR lookups at the wrong kiosk show the server-named kiosk from one request', async () => {
  for (const [redirect, shown] of [[{ property: 'property1', building: 'D' }, true], [{ property: 'property4', building: null }, true],
    [{ property: 'property3', building: null }, false], [{ property: 'property9', building: 'A' }, false], ['D', false], [null, false]]) {
    for (const start of [props => props.onCheckReservation('QA'), props => props.onScanReservationQr()]) {
      const urls = [];
      const h = await kiosk({ lookup: async url => { urls.push(url); return { ok: true, json: async () => ({ reservations: [], redirect }) }; } });
      await start(h.component('reservation-confirm').props); await h.settle();
      assert.equal(urls.length, 1, JSON.stringify(redirect)); assert(!urls[0].includes('searchAll'));
      if (!shown) {
        assert.equal(h.component('property-redirect-dialog'), undefined); assert(h.component('reservation-not-found')); assert(h.visible('B only'));
        continue;
      }
      assert.deepEqual(h.component('property-redirect-dialog').props.target, redirect);
      h.component('property-redirect-dialog').props.onClose(); h.render();
      assert.equal(h.component('property-redirect-dialog'), undefined); assert(h.component('on-site-reservation'));
    }
  }
});
test('name and QR lookups pass only a strict server room-pending flag to the not-found screen and clear it on retry', async () => {
  for (const [roomPending, shown] of [[true, true], ['true', false], [1, false], [undefined, false]]) {
    for (const start of [props => props.onCheckReservation('QA'), props => props.onScanReservationQr()]) {
      let next = { reservations: [], redirect: null, roomPending };
      const h = await kiosk({ lookup: async () => ({ ok: true, json: async () => next }) });
      await start(h.component('reservation-confirm').props); await h.settle();
      assert.equal(h.component('reservation-not-found').props.roomPending, shown, JSON.stringify(roomPending));
      // The red "this building only" notice would contradict "your booking exists".
      assert.equal(h.visible('B only'), !shown, JSON.stringify(roomPending));
      if (!shown) continue;
      // A later lookup that finds nothing must not keep the old "room pending" message.
      next = { reservations: [], redirect: null };
      h.component('reservation-not-found').props.onRecheck(); h.render();
      await h.component('reservation-confirm').props.onCheckReservation('QA'); await h.settle();
      assert.equal(h.component('reservation-not-found').props.roomPending, false);
    }
  }
  // A named kiosk wins over the flag.
  const h = await kiosk({ lookup: async () => ({ ok: true, json: async () => ({ reservations: [], redirect: { property: 'property1', building: 'D' }, roomPending: true }) }) });
  await h.component('reservation-confirm').props.onCheckReservation('QA'); await h.settle();
  assert(h.component('property-redirect-dialog')); assert.equal(h.component('reservation-not-found'), undefined);
});
test('in an overlay popup, closing wrong-kiosk guidance closes the popup instead of opening on-site sale', async () => {
  const h = await kiosk({ search: '?popup=true&direct=reservationConfirm',
    lookup: async () => ({ ok: true, json: async () => ({ reservations: [], redirect: { property: 'property1', building: 'C' } }) }) });
  await h.component('reservation-confirm').props.onCheckReservation('QA'); await h.settle();
  const sent = h.commands.length;
  h.component('property-redirect-dialog').props.onClose(); h.render();
  assert.deepEqual(h.commands.slice(sent), ['close-popup']);
  assert.equal(h.component('property-redirect-dialog'), undefined); assert.equal(h.component('on-site-reservation'), undefined);
});
test('wrong-kiosk guidance names the kiosk and closes itself after 30 seconds exactly once', () => {
  const timers = [], closed = [];
  const h = load('components/property-redirect-dialog.tsx', { 'next/image': { default: 'img' } },
    { setInterval() { return 0 }, clearInterval() {}, setTimeout(fn, ms) { timers.push({ fn, ms }); return timers.length }, clearTimeout() {} });
  let tree = h.render({ target: { property: 'property1', building: 'D' }, guestName: '', onClose: () => closed.push('first') });
  for (const effect of h.effects) effect();
  const said = value => text(tree).replace(/\s+/g, ' ').includes(value);
  assert(said('고객님')); assert(said('숙소는 더 비치스테이 D동')); assert(said('체크인은 D동 키오스크')); assert(h.component('img'));
  h.render({ target: { property: 'property1', building: 'D' }, guestName: '', onClose: () => closed.push('latest') });
  assert.equal(timers[0].ms, 30000); timers[0].fn(); assert.deepEqual(closed, ['latest']); // the latest parent callback
  // Kariv has no photo of its own; show none rather than a beach building.
  tree = h.render({ target: { property: 'property2', building: null }, guestName: 'QA', onClose() {} });
  assert.equal(h.component('img'), undefined); assert(said('QA님')); assert(said('체크인은 Kariv Hotel 키오스크'));
});
for (const malformed of [{}, { reservations: 'invalid' }, { reservations: [null] }]) {
  test('malformed name lookup becomes an explicit error, not missing-reservation or a blank details screen: ' + JSON.stringify(malformed), async () => {
    const h = await kiosk({ lookup: async () => ({ ok: true, json: async () => malformed }) });
    await h.component('reservation-confirm').props.onCheckReservation('QA'); await h.settle();
    assert.equal(h.component('reservation-not-found')?.props.lookupFailed, true); assert.equal(h.component('reservation-details'), undefined);
  });
}
for (const value of ['wrong-prefix', 'AGAIN:RESERVATION:', 'AGAIN:RESERVATION:a:b', 'AGAIN:RESERVATION:a b']) {
  test('invalid QR is rejected before an API lookup: ' + value, async () => {
    let lookups = 0;
    const h = await kiosk({ scan: async () => ({ success: true, value }), lookup: async () => { lookups++; throw new Error('Unexpected lookup'); } });
    await h.component('reservation-confirm').props.onScanReservationQr(); await h.settle();
    assert.equal(lookups, 0); assert(h.component('reservation-confirm')); assert.equal(h.component('reservation-confirm').props.loading, false);
  });
}
test('name lookup timeout releases duplicate guard for a later retry and uses connection-error UI', async () => {
  let calls = 0;
  const h = await kiosk({ lookup: async () => { calls++; throw new Error('Simulated timeout'); } });
  await h.component('reservation-confirm').props.onCheckReservation('QA'); await h.settle();
  assert.equal(h.component('reservation-not-found').props.lookupFailed, true);
  await h.navigate('reservationConfirm'); await h.settle();
  await h.component('reservation-confirm').props.onCheckReservation('QA'); await h.settle(); assert.equal(calls, 2);
});
test('cash/card method switching before hardware enable neither completes nor refunds and keeps the current amount', async () => {
  const h = cashScreen(0, true);
  for (let i = 0; i < 3; i++) {
    await h.button('결제수단 변경').onClick(); h.render(); h.button('카드 결제 30,000원').onClick(); h.render();
    assert.equal(h.component('Front').props.requiredAmount, 30000);
    h.component('Front').props.onBack(); h.render(); h.button('현금 결제 30,000원').onClick(); h.render();
  }
  assert.equal(h.calls.complete, 0); assert.equal(h.calls.cancelled, 0); assert.deepEqual(h.calls.dispense, []);
});

for (const payload of [{}, { roomsByType: { Standard: null } }, { roomsByType: { Standard: [null] } }]) {
  test('malformed available-room response is a lookup error, not an empty or crashed sale screen: ' + JSON.stringify(payload), async () => {
    const h = await onsite(); await h.malformedRooms(payload);
    assert(h.visible('객실 정보를 확인하지 못했습니다')); assert.equal(h.button('숙박 오늘 입실 · 내일 퇴실').disabled, true);
    assert.equal(h.button('대실 객실 확인 필요').disabled, true); assert.equal(h.component('PaymentScreen'), undefined);
  });
}
test('cash-return validation rejects all invalid values without losing the original liability', async () => {
  const h = await paymentContext(); h.value.startPayment(30000); h.value.addBill(10000);
  for (const amount of [NaN, Infinity, -10000, 0, 10001, 1.5]) {
    h.value.recordCashReturned(amount); assert.equal(h.value.paymentSession.acceptedAmount, 10000, String(amount));
  }
});
for (const extra of [
  { pendingBooking: { requestId: 'first', body: '{"requestId":"second"}' } },
  { acceptedBills: [null] },
  { acceptedAmount: -1 },
]) {
  test('corrupted saved payment fails closed: ' + JSON.stringify(extra), async () => {
    const h = await paymentContext(JSON.stringify({ isActive: true, requiredAmount: 30000, acceptedAmount: 0, acceptedBills: [], ...extra }));
    assert(h.value.storageError); assert.equal(h.value.startPayment(30000), false);
  });
}
async function cancellationPanel(scenario = {}, localStorage = storage()) {
  const calls = { terminal: 0, get: 0, patch: 0 };
  const reservationId = 'ONSITE-TEST';
  const h = load('components/card-payment-cancel.tsx', {}, { window: { localStorage, electronAPI: { tossFront: {
    cancelPayment: async () => { calls.terminal++; assert(localStorage.map.has('kiosk-pending-card-cancel-v1')); return scenario.cancel ? scenario.cancel() : { success: true, cancel: { cancelProof: { signature: 'test' } } }; },
  } } }, fetch: async (_url, options) => {
    if (options?.method === 'PATCH') { calls.patch++; return scenario.patch ? scenario.patch() : { ok: true, json: async () => ({ success: true }) }; }
    calls.get++; return scenario.lookup ? scenario.lookup(options) : { ok: true, json: async () => ({ payment: { reservationId, amount: 30000, status: 'claimed', paymentKey: 'test' } }) };
  } });
  let tree = h.render(); for (const effect of h.effects) effect(); tree = h.render();
  const lookup = async () => { nodes(tree).find(n => n.type === 'input').props.onChange({ target: { value: reservationId } }); h.render(); await h.button('조회').onClick(); tree = h.render(); };
  return { ...h, calls, localStorage, lookup };
}
test('lost physical cancellation response survives restart and cannot issue another terminal cancellation', async () => {
  let release;
  const h = await cancellationPanel({ cancel: () => new Promise((_, reject) => { release = () => reject(new Error('Lost terminal reply')); }) }); await h.lookup();
  const cancel = h.button('이 결제 승인취소').onClick;
  const pending = cancel(); await cancel(); assert.equal(h.calls.terminal, 1);
  release(); await pending; h.render(); await h.button('이 결제 승인취소').onClick(); h.render();
  assert.equal(h.calls.terminal, 1); assert.equal(h.calls.patch, 0);
  const restored = await cancellationPanel({}, h.localStorage); assert(restored.visible('단말기 취소 결과를 관리자와 확인해주세요'));
  await restored.button('조회').onClick(); assert.equal(restored.calls.terminal, 0); assert.equal(restored.calls.get, 0);
});
test('lost cancellation record response survives restart and retries signed record only', async () => {
  const h = await cancellationPanel({ patch: () => { throw new Error('Response lost after record commit'); } }); await h.lookup();
  await h.button('이 결제 승인취소').onClick(); h.render(); assert.equal(h.calls.terminal, 1); assert.equal(h.calls.patch, 1);
  const restored = await cancellationPanel({}, h.localStorage);
  await restored.button('취소 기록 저장만 다시 시도').onClick(); restored.render();
  assert.equal(restored.calls.terminal, 0); assert.equal(restored.calls.patch, 1); assert.equal(h.localStorage.map.size, 0);
});
test('corrupted cancellation storage visibly disables lookup as well as guarding its handler', async () => {
  const h = await cancellationPanel({}, storage({ 'kiosk-pending-card-cancel-v1': '{bad' }));
  assert(h.visible('이전 취소 기록을 읽지 못했습니다')); assert.equal(h.button('조회').disabled, true);
  await h.button('조회').onClick(); assert.equal(h.calls.get, 0);
});
test('malformed cancellation lookup cannot render an actionable payment or throw', async () => {
  const h = await cancellationPanel({ lookup: () => ({ ok: true, json: async () => ({ payment: {} }) }) });
  await h.lookup(); assert(h.visible('결제 기록 조회')); assert(!h.visible('이 결제 승인취소')); assert.equal(h.calls.terminal, 0);
});
test('cancellation lookup sets a bounded request signal and timeout restores its input', async () => {
  let signal;
  const h = await cancellationPanel({ lookup: options => { signal = options?.signal; throw new Error('Lookup timed out'); } });
  await h.lookup(); assert(signal); assert.equal(h.button('조회').disabled, false); assert(h.visible('결제 기록 조회에 실패했습니다')); assert.equal(h.calls.terminal, 0);
});
test('confirmed empty password displays assistance, never a false password-printed claim', () => {
  const h = load('components/check-in-complete.tsx', {
    'next/image': { default: 'img' }, '@/lib/printer-utils-unified': {}, '@/lib/location-utils': { getBuildingZoomImagePath: () => '/test.png' },
    '@/lib/audio-utils': {}, '@/hooks/use-idle-timer': { useIdleTimer() {} }, '@/lib/property-utils': {},
  });
  h.render({ reservation: { roomNumber: 'B901', password: '' }, revealedInfo: { roomNumber: 'B901', password: '', floor: '9' } });
  assert(h.visible('결제와 체크인이 완료되었습니다')); assert(h.visible('관리자에게 문의해주세요')); assert(!h.visible('객실번호와 비밀번호가 적혀 있습니다'));
});

test('change owed completion displays the contact line, passes receipt data, and returns home unattended', async () => {
  for (const payment of [undefined, { method: 'CASH', changeOwed: 20000, changeUncertain: false },
    { method: 'CASH', changeOwed: 40000, changeUncertain: true }]) {
    const timers = [], printed = [], navigation = []
    const h = load('components/check-in-complete.tsx', { 'next/image': { default: 'img' },
      '@/lib/location-utils': { getBuildingZoomImagePath: () => '/test.png' },
      '@/lib/printer-utils-unified': { printReceipt: async data => { printed.push(data); return true } },
      '@/lib/audio-utils': {}, '@/hooks/use-idle-timer': { useIdleTimer() {} }, '@/lib/property-utils': {},
    }, { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length }, clearTimeout() {}, setInterval: () => 1, clearInterval() {} })
    const props = { reservation: { roomNumber: 'C901', payment }, onNavigate: screen => navigation.push(screen) }
    h.render(props); h.effects[1](); timers.find(timer => timer.ms === 1000).fn()
    await new Promise(resolve => setImmediate(resolve)); h.render(props)
    assert.equal(printed.length, 1)
    assert.equal(Object.hasOwn(printed[0], 'changeOwed'), !!payment)
    if (payment) { assert.equal(printed[0].changeOwed, payment.changeOwed); assert(h.visible(`미지급 거스름돈 ${payment.changeOwed.toLocaleString()}원 · 문의 010-5126-4644`)) }
    else assert(!h.visible('미지급 거스름돈'))
    timers.find(timer => timer.ms === 25000).fn(); assert.deepEqual(navigation, ['standby'])
  }
})

test('failed check-in print retries only the receipt once and preserves room information', async () => {
  const timers = []; let prints = 0, finish;
  const h = load('components/check-in-complete.tsx', {
    'next/image': { default: 'img' }, '@/lib/location-utils': { getBuildingZoomImagePath: () => '/test.png' },
    '@/lib/printer-utils-unified': { getLastPrinterError: () => 'WOOSIM WSP-CP383 Windows 프린터 없음: Microsoft XPS Document Writer', printReceipt: async data => {
      prints++; assert.equal(data.roomNumber, 'B901');
      return prints === 1 ? false : new Promise(resolve => finish = resolve);
    } }, '@/lib/audio-utils': {}, '@/hooks/use-idle-timer': { useIdleTimer() {} }, '@/lib/property-utils': {},
  }, { setTimeout: fn => { timers.push(fn); return timers.length }, clearTimeout() {}, setInterval: () => 1, clearInterval() {},
    fetch: () => assert.fail('receipt retry must not check in or charge again') });
  const render = () => h.render({ reservation: { roomNumber: 'B901', guestName: '테스트', password: 'QA' }, revealedInfo: { roomNumber: 'B901', password: 'QA', floor: '9' } });
  render(); h.effects[1](); timers[0](); await new Promise(resolve => setImmediate(resolve)); render();
  assert(h.visible('화면의 객실 정보를 확인해 주세요')); assert(!h.visible('WOOSIM')); assert(!h.visible('Microsoft XPS'));
  assert(h.visible('B901')); assert(h.visible('QA')); assert.equal(prints, 1);
  const retry = h.button('안내지만 다시 인쇄'); retry.onClick(); retry.onClick(); assert.equal(prints, 2);
  finish(true); await new Promise(resolve => setImmediate(resolve)); render();
  assert(h.visible('인쇄 요청을 전달했습니다')); assert(h.visible('B901')); assert(!h.visible('안내지만 다시 인쇄'));
});

for (const failure of ['failed', 'exception']) {
  test(`check-in print ${failure} shows guest guidance and returns home after 25 seconds without input`, async () => {
    const timers = [], navigation = []
    const h = load('components/check-in-complete.tsx', {
      'next/image': { default: 'img' }, '@/lib/location-utils': { getBuildingZoomImagePath: () => '/test.png' },
      '@/lib/printer-utils-unified': { printReceipt: async () => {
        if (failure === 'exception') throw Error('C:\\Windows\\WOOSIM driver fault')
        return false
      } }, '@/lib/audio-utils': {}, '@/hooks/use-idle-timer': { useIdleTimer() {} }, '@/lib/property-utils': {},
    }, { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length }, clearTimeout() {},
      setInterval: () => 1, clearInterval() {}, fetch: () => assert.fail('no check-in or payment replay') })
    const props = { revealedInfo: { roomNumber: 'B101', password: 'QA1234', floor: '1' }, onNavigate: screen => navigation.push(screen) }
    h.render(props); h.effects[1](); timers.find(timer => timer.ms === 1000).fn()
    await new Promise(resolve => setImmediate(resolve)); h.render(props)
    assert(h.visible('화면의 객실 정보를 확인해 주세요')); assert(h.visible('B101')); assert(h.visible('QA1234'))
    assert(!h.visible('WOOSIM')); assert(!h.visible('Windows')); h.button('안내지만 다시 인쇄')
    assert(h.visible('25초 후 자동으로 처음 화면'))
    timers.find(timer => timer.ms === 25000).fn()
    assert.deepEqual(navigation, ['standby'])
  })
}
test('reservation input ignores whitespace and disables keyboard/scan while loading', () => {
  let checks = 0;
  const h = load('components/reservation-confirm.tsx', { './korean-keyboard': { default: 'Keyboard' }, '@/lib/location-utils': { getLocationTitle: () => 'B' },
    '@/lib/audio-utils': {}, '@/hooks/use-idle-timer': { useIdleTimer() {} }, '@/lib/property-utils': {} });
  const props = { guestName: '  ', onCheckReservation: () => checks++, onScanReservationQr() {}, onNavigate() {}, setGuestName() {} };
  h.render(props); assert.equal(h.button('예약 확인하기').disabled, true); h.component('Keyboard').props.onEnter(); assert.equal(checks, 0);
  h.render({ ...props, guestName: '테스트', loading: true }); assert.equal(h.component('Keyboard').props.disabled, true);
  h.component('Keyboard').props.onEnter(); assert.equal(checks, 0);
  assert.equal(h.button('예약 QR 스캔 문자 또는 예약 사이트의 QR을 보여주세요').disabled, true);
  h.render({ ...props, guestName: '테스트' }); h.component('Keyboard').props.onEnter(); assert.equal(checks, 1);
});
test('actual idle hook schedules 60 seconds, resets on touch, and removes listeners/timer on unmount', () => {
  const timers = new Map(), listeners = new Map(); let timerId = 0, calls = 0;
  const h = load('hooks/use-idle-timer.ts', {}, {
    setTimeout(fn, duration) { const id = ++timerId; timers.set(id, { fn, duration }); return id; }, clearTimeout: id => timers.delete(id),
    document: { addEventListener: (key, fn) => listeners.set(key, fn), removeEventListener: key => listeners.delete(key) },
  });
  h.render({ onIdle: () => calls++ }, 'useIdleTimer'); const cleanup = h.effects[0]();
  assert.equal(timers.get(1).duration, 60000); listeners.get('touchstart')(); assert(!timers.has(1)); assert.equal(timers.get(2).duration, 60000);
  timers.get(2).fn(); assert.equal(calls, 1); cleanup(); assert.equal(listeners.size, 0); assert(!timers.has(2));
});

test('administrator session prompts once, uses native verification, and clears on exit without persistence', async () => {
  const attempts = [];
  const h = load('contexts/admin-context.tsx', { '@/components/admin-keypad': { default: 'AdminKeypad' } }, {
    window: { electronAPI: { paymentRecovery: { authorize: async value => {
      attempts.push(value); return { success: value === 'pc-local-test', error: 'native rejection' };
    } } } },
  });
  const render = () => h.render({ children: null }, 'AdminProvider').props.value;
  let session = render(); assert.equal(session.password, '');
  const first = session.authenticate(), second = session.authenticate();
  assert.equal(first, second); render();
  const gate = h.component('AdminKeypad').props;
  await assert.rejects(gate.verifyPassword('wrong'), /native rejection/);
  assert.equal(render().password, '');
  assert.equal(await gate.verifyPassword('pc-local-test'), true);
  gate.onConfirm('pc-local-test'); assert.equal(await first, true);
  session = render(); assert.equal(session.password, 'pc-local-test'); assert(!h.component('AdminKeypad'));
  assert.equal(await session.authenticate(), true); render(); assert(!h.component('AdminKeypad'));
  assert.deepEqual(attempts, ['wrong', 'pc-local-test']);
  session.lock(); assert.equal(render().password, '');
  const cancelled = session.authenticate(); render(); h.component('AdminKeypad').props.onClose();
  assert.equal(await cancelled, false); assert.equal(render().password, '');
});

test('administrator shortcut enters web directly only after successful authentication and stays blocked during a payment', async () => {
  for (const paymentActive of [false, true]) {
    let authorize; const modes = [], calls = [];
    const h = await kiosk({ paymentActive, authenticate: () => { calls.push('auth'); return new Promise(resolve => authorize = resolve); }, onChangeMode: mode => modes.push(mode) });
    const event = { key: 'Backspace', ctrlKey: true, shiftKey: true, altKey: false, repeat: false, preventDefault() {} };
    h.keyHandlers.forEach(fn => fn(event)); await h.settle(); assert.deepEqual(modes, []);
    if (paymentActive) { assert.equal(calls.length, 0); continue; }
    assert.equal(calls.length, 1); authorize(false); await h.settle(); assert.deepEqual(modes, []);
    h.keyHandlers.forEach(fn => fn(event)); authorize(true); await h.settle(); assert.deepEqual(modes, ['web']);
  }
});

test('direct administrator URL gates all tabs and exiting clears the shared credential', () => {
  let password = '', requests = 0, locks = 0, exits = 0;
  const deps = { '@/contexts/admin-context': { useAdmin: () => ({ password, authenticate: async () => { requests++; return false; }, lock() { locks++; password = ''; } }) },
    '@/components/ui/tabs': {} };
  for (const file of ['room-info', 'printer-test', 'room-type-settings', 'device-status', 'device-settings',
    'pms-rate-settings', 'card-payment-cancel', 'cash-device-diagnostics', 'card-key-admin']) deps['@/components/' + file] = { default: file };
  const h = load('components/web-layout.tsx', deps);
  const props = { onChangeMode() { exits++; } };
  assert.equal(h.render(props).type, 'div'); h.effects.forEach(fn => fn()); assert.equal(requests, 1);
  password = 'verified-test'; const workspace = h.render(props); assert.equal(typeof workspace.type, 'function');
  workspace.props.onChangeMode(); assert.equal(locks, 1); assert.equal(exits, 1); assert.equal(h.render(props).type, 'div');
});

test('password keypad supports physical typing, Enter without duplicate verification, retry, and Escape', async () => {
  let release, attempts = 0, closes = 0; const confirmed = [], listeners = [];
  const h = load('components/admin-keypad.tsx', {
    '@/lib/printer-utils-unified': { isPrinterConnected: () => false }, '@/lib/bill-acceptor-utils': { isBillAcceptorConnected: () => false },
    '@/lib/bill-dispenser-utils': { isBillDispenserConnected: () => false },
  }, { window: { addEventListener: (_type, fn) => listeners.push(fn), removeEventListener() {} }, setInterval() {}, clearInterval() {} });
  const props = { showDevices: false, onClose: () => closes++, onConfirm: value => confirmed.push(value),
    verifyPassword: () => { attempts++; return new Promise(resolve => release = resolve); } };
  h.render(props); h.effects.forEach(fn => fn());
  assert.equal(h.component('input').props.autoFocus, true);
  h.component('input').props.onChange({ target: { value: 'typed-test' } }); h.render(props);
  const enter = h.component('input').props.onKeyDown;
  enter({ key: 'Enter', nativeEvent: { isComposing: true }, preventDefault() {} }); assert.equal(attempts, 0);
  const key = { key: 'Enter', nativeEvent: {}, preventDefault() {} };
  enter(key); enter(key); assert.equal(attempts, 1); release(false); await new Promise(resolve => setImmediate(resolve));
  h.render(props); assert.equal(h.component('input').props.value, ''); assert(h.visible('비밀번호가 일치하지 않습니다'));
  h.component('input').props.onChange({ target: { value: 'typed-test' } }); h.render(props);
  h.component('input').props.onKeyDown(key); release(true); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(confirmed, ['typed-test']); listeners.forEach(fn => fn({ key: 'Escape' })); assert.equal(closes, 1);
});

test('room cards register the exact listed room, show immediate readiness and confirm only replacement', async () => {
  let registered = false, confirmations = 0, allowReplace = false;
  const h = load('components/room-info.tsx', {
    '@/components/card-key-admin': { default: 'CardKeyAdmin' }, '@/lib/printer-utils': {},
    '@/contexts/admin-context': { useAdmin: () => ({ password: 'verified-test' }) },
  }, { window: { confirm: () => { confirmations++; return allowReplace }, electronAPI: { cardKey: {
    checkInRequired: async () => true, available: async () => true,
    run: async () => ({ success: true, rooms: registered ? [{ room: 'C105', registeredAt: '2026-10-07' }] : [] }),
  } } }, fetch: async () => ({ ok: true, json: async () => ({ rooms: [{ roomNumber: 'C105', building: 'C', floor: '1', roomType: 'Test', status: '공실' }] }) }) });
  const props = { onBusy() {} }; h.render(props); for (const effect of h.effects) effect();
  await new Promise(resolve => setImmediate(resolve)); h.render(props);
  assert(h.visible('원본 카드 미등록')); h.button('원본 카드 등록').onClick(); h.render(props);
  assert.equal(h.component('CardKeyAdmin').props.request.room, 'C105'); assert.equal(confirmations, 0);
  registered = true; h.component('CardKeyAdmin').props.onRegistered(); await new Promise(resolve => setImmediate(resolve));
  h.component('CardKeyAdmin').props.onClose(); h.render(props);
  assert(h.visible('카드 등록됨 · 자동 발급 사용')); assert(!h.visible('문 열림'));
  h.button('원본 카드 변경').onClick(); h.render(props); assert.equal(h.component('CardKeyAdmin'), undefined);
  allowReplace = true; h.button('원본 카드 변경').onClick(); h.render(props);
  assert.equal(h.component('CardKeyAdmin').props.request.registeredAt, '2026-10-07');
});

test('customer card helper retries only busy, never repeats a physical failure and skips unsupported properties', async () => {
  let calls = 0; const responses = [{ success: false, reason: 'busy' }, { success: false, reason: 'not_taken', settled: true }];
  const { exports: helper } = load('lib/check-in-card.ts', {}, { setTimeout: fn => fn(), window: { electronAPI: { cardKey: {
    checkInRequired: async () => true, available: async () => true, ready: async () => ({ success: false, reason: 'empty' }),
    issueCheckIn: async () => { calls++; return responses.shift() },
  } } } });
  assert.equal(await helper.issueCheckInCard(undefined), undefined); assert.equal(calls, 0);
  await assert.rejects(() => helper.checkCardBeforePayment('C105'), /카드가 없습니다/);
  assert.equal((await helper.issueCheckInCard({ required: true, ticket: 'signed' })).reason, 'not_taken'); assert.equal(calls, 2);
  assert.equal((await helper.issueCheckInCard({ required: true })).reason, 'disabled'); assert.equal(calls, 2);
});

test('room issuance reuses entry authentication, starts once, and defaults to UID-only', async () => {
  const calls = [];
  const h = load('components/card-key-admin.tsx', {
    '@/contexts/admin-context': { useAdmin: () => ({ password: 'verified-test' }) },
  }, { crypto: { randomUUID }, window: { electronAPI: { cardKey: { onProgress() {}, run: async (command, input) => {
    calls.push({ command, input }); return command === 'list' ? { success: true, rooms: [{ room: 'C105', registeredAt: '2026-10-07' }] } :
      { success: true, settled: true, issueMode: input.issueMode, dispenseMs: 1600 };
  } } } } });
  const props = { onBusy() {}, request: { room: 'C105', command: 'issue' } };
  h.render(props); h.effects.forEach(fn => fn()); h.effects.forEach(fn => fn());
  await new Promise(resolve => setImmediate(resolve)); h.render(props);
  assert.equal(calls.length, 1); assert.equal(calls[0].command, 'issue');
  assert.equal(calls[0].input.room, 'C105'); assert.equal(calls[0].input.issueMode, 'uid_only');
  assert.equal(calls[0].input.password, 'verified-test'); assert.equal(calls[0].input.confirmed, true);
  assert(h.visible('1.6초')); assert(h.visible('수령이 완료'));
});

for (const fault of ['corrupt image', 'decode timeout']) {
  test('beach guide ' + fault + ' keeps the map, prints once and returns to standby', async () => {
    const timers = [], exits = [], audio = []
    let prints = 0
    const h = load('components/check-in-complete.tsx', {
      'next/image': { default: 'img' }, '@/lib/location-utils': { getBuildingZoomImagePath: () => '/old.png' },
      '@/lib/printer-utils-unified': { getPrinterModel: () => 'fake', printReceipt: async () => { prints++; return true } },
      '@/lib/audio-utils': { playCheckInGuide: (...args) => audio.push(args), stopAllAudio() {} },
      '@/hooks/use-idle-timer': { useIdleTimer() {} }, '@/lib/property-utils': {},
    }, { process: { env: {} }, setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length },
      clearTimeout() {}, setInterval: () => 1, clearInterval() {}, fetch: () => assert.fail('must not replay check-in') })
    const props = { guideScope: { property: 'property1', building: 'D' }, onNavigate: screen => exits.push(screen),
      revealedInfo: { roomNumber: 'D211', password: 'QA1234', floor: '2' } }
    h.render(props)
    h.effects[0](); h.effects[1]()
    for (const timer of timers.filter(t => t.ms === 1000)) timer.fn()
    await new Promise(resolve => setImmediate(resolve))
    h.render(props)
    const wrapper = h.component('BeachRoomGuide').props
    assert.equal(wrapper.scope, props.guideScope)
    assert.equal(wrapper.room, 'D211')
    assert.deepEqual(audio, [['D211', 'D', true]])
    let timeout
    const g = load('components/beach-room-guide.tsx', {
      '../lib/beach-guide': load('lib/beach-guide.ts').exports,
      '../lib/beach-guide-map': { drawGuide() { assert.fail('bad asset must not draw') } },
    }, {
      window: { setTimeout(fn) { timeout = fn }, clearTimeout() {} },
      Image: class { decode() { return fault === 'corrupt image' ? Promise.reject(Error('bad')) : new Promise(() => {}) } },
    })
    const journey = g.exports.default(wrapper)
    g.exports.Journey = journey.type
    g.render(journey.props, 'Journey')
    const dispose = g.effects[0]()
    if (fault === 'decode timeout') timeout()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(g.render(journey.props, 'Journey'), wrapper.children)
    assert.equal(g.component('img').props.src, '/building-d-zoom.png')
    dispose()
    assert.equal(prints, 1)
    timers.find(t => t.ms === 25000).fn()
    assert.deepEqual(exits, ['standby'])
  })
}
