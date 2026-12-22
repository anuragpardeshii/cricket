import { test, expect, type Page, type Route } from '@playwright/test';

function lobby() {
  return { id: 'recovery-room', code: 'ABCD', version: 1, serverTime: Date.now() / 1000,
    you: 'alice', host: true, visibility: 'private', standings: [], state: {
      phase: 'lobby', format: 'knockout', capacity: 2, competition: 't20', seconds: 30,
      turn: 0, taken: [], matches: [], champion: null, kickRequired: 1,
      members: [{ id: 'alice', name: 'Alice', xi: {}, is_ai: false, ready: false },
        { id: 'bob', name: 'Bob', xi: {}, is_ai: false, ready: false }],
    } };
}
const identity = { user: { id: 'alice', username: 'Alice', is_admin: false }, csrf: 'test', guest: false };
async function restoreRoom(page: Page) {
  await page.addInitScript(() => sessionStorage.setItem('out-online-room', 'recovery-room'));
  await page.route('**/api/auth/me', route => route.fulfill({ json: identity }));
}

test('room stays current with blocked sockets and stops polling after reconnect', async ({ page }) => {
  await page.clock.install();
  const room = lobby();
  let available = false, reads = 0;
  await restoreRoom(page);
  await page.route('**/api/rooms/recovery-room', route => { reads++; return route.fulfill({ json: room }); });
  await page.route('**/api/rooms/recovery-room/connection', route => available
    ? route.fulfill({ json: { ticket: 'test', url: '/api/rooms/recovery-room/live', voiceAvailable: false } })
    : route.fulfill({ status: 503, json: { detail: 'Service unavailable' } }));
  await page.routeWebSocket('**/api/rooms/recovery-room/live', socket => {
    socket.onMessage(() => socket.send(JSON.stringify({ type: 'room', room })));
  });
  await page.goto('/rooms');
  await expect(page.getByText('0/2 players ready', { exact: true })).toBeVisible();
  room.state.members[1].ready = true; room.version++;
  await page.clock.runFor(3500);
  await expect(page.getByText('1/2 players ready', { exact: true })).toBeVisible();
  available = true;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(page.getByText('Live room connection', { exact: true })).toBeVisible();
  // Drain the one refresh issued on resume; healthy sockets suppress polling.
  await page.clock.runFor(1000);
  const readsWhenLive = reads;
  await page.clock.runFor(10000);
  expect(reads).toBe(readsWhenLive);
});

test('a hung action times out, releases controls, and reconciles without replay', async ({ page }) => {
  await page.clock.install();
  const room = lobby(); let writes = 0;
  await restoreRoom(page);
  await page.route('**/api/rooms/recovery-room', route => route.fulfill({ json: room }));
  await page.route('**/api/rooms/recovery-room/connection', route => route.fulfill({ json: {
    ticket: 'test', url: '/api/rooms/recovery-room/live', voiceAvailable: false,
  } }));
  await page.routeWebSocket('**/api/rooms/recovery-room/live', socket => {
    socket.onMessage(message => socket.send(JSON.stringify(JSON.parse(String(message)).type === 'authenticate'
      ? { type: 'room', room } : { type: 'heartbeat' })));
  });
  await page.route('**/api/rooms/recovery-room/ready', () => {
    writes++; room.state.members[0].ready = true; room.version++;
    // The server committed the change but the response never reached the client.
  });
  await page.goto('/rooms');
  await expect(page.getByText('Live room connection', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Ready', exact: true }).click();
  await expect.poll(() => writes).toBe(1);
  await expect(page.getByRole('button', { name: 'Ready', exact: true })).toBeDisabled();
  await page.clock.runFor(16000);
  await expect(page.getByRole('alert')).toContainText('took too long');
  await expect(page.getByRole('button', { name: 'Not ready', exact: true })).toBeEnabled();
  expect(writes).toBe(1);
});

test('returning to a stale tab refreshes the room and replaces its socket', async ({ page }) => {
  await page.clock.install();
  const room = lobby(); let connections = 0;
  await restoreRoom(page);
  await page.route('**/api/rooms/recovery-room', route => route.fulfill({ json: room }));
  await page.route('**/api/rooms/recovery-room/connection', route => route.fulfill({ json: {
    ticket: 'test', url: '/api/rooms/recovery-room/live', voiceAvailable: false,
  } }));
  await page.routeWebSocket('**/api/rooms/recovery-room/live', socket => {
    connections++;
    socket.onMessage(message => {
      if (JSON.parse(String(message)).type === 'authenticate') socket.send(JSON.stringify({ type: 'room', room }));
      // Simulate a half-open socket: no heartbeat responses after authentication.
    });
  });
  await page.goto('/rooms');
  await expect(page.getByText('Live room connection', { exact: true })).toBeVisible();
  room.state.members[1].ready = true; room.version++;
  await page.clock.runFor(16000);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByText('1/2 players ready', { exact: true })).toBeVisible();
  await expect.poll(() => connections).toBe(2);
  await expect(page.getByText('Live room connection', { exact: true })).toBeVisible();
});

test('temporary practice restore failure preserves the saved game and retries', async ({ page }) => {
  await page.clock.install();
  await page.addInitScript(() => sessionStorage.setItem('out-game', 'saved-practice'));
  await page.route('**/api/auth/me', route => route.fulfill({ json: identity }));
  let attempts = 0;
  await page.route('**/api/games/saved-practice', route => ++attempts === 1
    ? route.fulfill({ status: 503, json: { detail: 'Service unavailable' } })
    : route.fulfill({ json: { id: 'saved-practice', version: 2, opponentCount: 0,
      state: { screen: 'draft', competition: 't20', turn: 'you', yourXI: {}, opponentXI: {}, taken: {}, pickNumber: 1, rerollsUsed: 0, rolled: null } } }));
  await page.goto('/');
  await expect(page.getByRole('alert')).toContainText('Reconnecting to your saved game');
  expect(await page.evaluate(() => sessionStorage.getItem('out-game'))).toBe('saved-practice');
  await page.clock.runFor(1500);
  await expect(page.getByRole('button', { name: 'ROLL SQUAD', exact: true })).toBeEnabled();
  expect(attempts).toBe(2);
});


test('hung ticket requests still allow snapshots; fallback reads never overlap and stop on removal', async ({ page }) => {
  await page.clock.install();
  const room = lobby(); let reads = 0, tickets = 0;
  let heldRead: Route | undefined;
  await restoreRoom(page);
  await page.route('**/api/rooms/public?*', route => route.fulfill({ json: { rooms: [], total: 0, page: 1, page_size: 10 } }));
  await page.route('**/api/rooms/recovery-room', route => {
    reads++;
    if (reads === 1) return route.fulfill({ json: room });
    if (reads === 2) { heldRead = route; return; }
    return route.fulfill({ status: 403, json: { detail: 'You have left or been removed from this room.' } });
  });
  await page.route('**/api/rooms/recovery-room/connection', () => { tickets++; });
  await page.goto('/rooms');
  await expect(page.getByRole('heading', { name: 'Waiting room' })).toBeVisible();
  await page.clock.runFor(3500);
  await expect.poll(() => reads).toBe(2);
  await page.clock.runFor(6500);
  expect(reads).toBe(2);
  await heldRead!.fulfill({ status: 503, json: { detail: 'Service unavailable' } });
  await page.clock.runFor(3500);
  await expect(page.getByRole('alert')).toContainText('removed from this room');
  await expect(page.getByRole('heading', { name: 'Waiting room' })).toHaveCount(0);
  expect(await page.evaluate(() => sessionStorage.getItem('out-online-room'))).toBeNull();
  await page.clock.runFor(15000);
  expect(reads).toBe(3);
  expect(tickets).toBe(1);
});

test('practice recovers a committed roll after a lost response without rolling twice', async ({ page }) => {
  await page.clock.install();
  await page.addInitScript(() => sessionStorage.setItem('out-game', 'saved-practice'));
  await page.route('**/api/auth/me', route => route.fulfill({ json: identity }));
  let writes = 0, reads = 0;
  const game: any = { id: 'saved-practice', version: 1, opponentCount: 0, state: {
    screen: 'draft', competition: 't20', turn: 'you', yourXI: {}, opponentXI: {}, taken: {}, pickNumber: 1, rerollsUsed: 0, rolled: null,
  } };
  await page.route('**/api/games/saved-practice', route => ++reads === 2
    ? route.fulfill({ status: 503, json: { detail: 'Service unavailable' } })
    : route.fulfill({ json: game }));
  await page.route('**/api/games/saved-practice/actions', () => {
    writes++; game.version++;
    game.state.rolled = { country: 'INDIA', tournament: 'T20 WORLD CUP 2024', players: [
      { id: 'test-player', name: 'Test Player', role: 'OP', rating: 80, squad: 'INDIA 2024' },
    ] };
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'ROLL SQUAD', exact: true }).click();
  await expect.poll(() => writes).toBe(1);
  await page.clock.runFor(16000);
  await expect(page.getByRole('button', { name: 'ROLLING…', exact: true })).toHaveCount(0);
  await page.clock.runFor(2000);
  await expect(page.getByRole('button', { name: 'REROLL', exact: true })).toBeEnabled();
  expect(writes).toBe(1);
  expect(await page.evaluate(() => sessionStorage.getItem('out-game'))).toBe('saved-practice');
});
