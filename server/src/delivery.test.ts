import { describe, expect, it, vi } from 'vitest';
import { interceptBallPackets, SocketDeliveryOrder } from './delivery.js';

const d = (seq: number) => ({ seq });

describe('SocketDeliveryOrder', () => {
  it('replays all deliveries after an old sequence in order', async () => {
    const got: number[] = [];
    const order = new SocketDeliveryOrder(1, x => got.push(x.seq));
    await order.replay(async cursor => ({ deliveries: [2, 3, 4].filter(seq => seq > cursor).map(d), hasMore: false }));
    expect(got).toEqual([2, 3, 4]);
  });

  it('buffers live deliveries arriving during replay and flushes after history', async () => {
    const got: number[] = [];
    const order = new SocketDeliveryOrder(0, x => got.push(x.seq));
    await order.replay(async () => { order.accept(d(3)); order.accept(d(2)); return { deliveries: [d(1)], hasMore: false }; });
    expect(got).toEqual([1, 2, 3]);
  });

  it('deduplicates sequence numbers between replay and live delivery', async () => {
    const got: number[] = [];
    const order = new SocketDeliveryOrder(0, x => got.push(x.seq));
    await order.replay(async () => { order.accept(d(2)); return { deliveries: [d(1), d(2)], hasMore: false }; });
    order.accept(d(2)); order.accept(d(3));
    expect(got).toEqual([1, 2, 3]);
  });

  it('sorts multiple buffered deliveries that arrive out of order', async () => {
    const got: number[] = [];
    const order = new SocketDeliveryOrder(0, x => got.push(x.seq));
    await order.replay(async () => { [4, 2, 3].forEach(seq => order.accept(d(seq))); return { deliveries: [d(1)], hasMore: false }; });
    expect(got).toEqual([1, 2, 3, 4]);
  });

  it('fetches more than one replay page', async () => {
    const got: number[] = [];
    const cursors: number[] = [];
    const pages = new Map([[0, [1, 2]], [2, [3, 4]], [4, [5]]]);
    const order = new SocketDeliveryOrder(0, x => got.push(x.seq));
    await order.replay(async cursor => { cursors.push(cursor); const deliveries = pages.get(cursor)!.map(d); return { deliveries, hasMore: cursor < 4 }; });
    expect(cursors).toEqual([0, 2, 4]);
    expect(got).toEqual([1, 2, 3, 4, 5]);
  });

  it('preserves order when a delivery arrives reentrantly during flush', async () => {
    const got: number[] = [];
    let order!: SocketDeliveryOrder<{ seq: number }>;
    order = new SocketDeliveryOrder(0, x => { got.push(x.seq); if (x.seq === 2) order.accept(d(4)); });
    await order.replay(async () => { order.accept(d(3)); order.accept(d(2)); return { deliveries: [d(1)], hasMore: false }; });
    expect(got).toEqual([1, 2, 3, 4]);
  });

  it('recovers a missing sequence from history before later live deliveries', async () => {
    const got: number[] = [];
    const requests: number[][] = [];
    const order = new SocketDeliveryOrder(0, x => got.push(x.seq), async (after, through) => { requests.push([after, through]); return [d(1), d(2)]; });
    await order.replay(async () => ({ deliveries: [], hasMore: false }));
    order.accept(d(3));
    await vi.waitFor(() => expect(got).toEqual([1, 2, 3]));
    expect(requests).toEqual([[0, 2]]);
  });

  it('deduplicates a sequence delivered live while recovery is in progress', async () => {
    const got: number[] = [];
    let finish!: (items: { seq: number }[]) => void;
    const order = new SocketDeliveryOrder<{ seq: number }>(0, x => got.push(x.seq), () => new Promise<{ seq: number }[]>(resolve => { finish = resolve; }));
    await order.replay(async () => ({ deliveries: [], hasMore: false }));
    order.accept(d(2));
    order.accept(d(1));
    finish([d(1)]);
    await vi.waitFor(() => expect(got).toEqual([1, 2]));
  });

  it('queues new live deliveries while recovery is in progress', async () => {
    const got: number[] = [];
    let finish!: (items: { seq: number }[]) => void;
    const order = new SocketDeliveryOrder<{ seq: number }>(0, x => got.push(x.seq), () => new Promise<{ seq: number }[]>(resolve => { finish = resolve; }));
    await order.replay(async () => ({ deliveries: [], hasMore: false }));
    order.accept(d(3));
    order.accept(d(4));
    finish([d(1), d(2)]);
    await vi.waitFor(() => expect(got).toEqual([1, 2, 3, 4]));
  });

  it('retries a failed recovery when another delivery arrives', async () => {
    const got: number[] = [];
    let attempts = 0;
    const order = new SocketDeliveryOrder(0, x => got.push(x.seq), async () => { attempts++; if (attempts === 1) throw new Error('temporary'); return [d(1), d(2)]; });
    await order.replay(async () => ({ deliveries: [], hasMore: false }));
    order.accept(d(3));
    await vi.waitFor(() => expect(attempts).toBe(1));
    order.accept(d(4));
    await vi.waitFor(() => expect(got).toEqual([1, 2, 3, 4]));
    expect(attempts).toBe(2);
  });

  it('discards pending recovery results after disconnect', async () => {
    const got: number[] = [];
    let finish!: (items: { seq: number }[]) => void;
    const order = new SocketDeliveryOrder<{ seq: number }>(0, x => got.push(x.seq), () => new Promise<{ seq: number }[]>(resolve => { finish = resolve; }));
    await order.replay(async () => ({ deliveries: [], hasMore: false }));
    order.accept(d(2));
    order.close();
    finish([d(1)]);
    await Promise.resolve();
    expect(got).toEqual([]);
    order.accept(d(3));
    expect(got).toEqual([]);
  });

  it('intercepts room broadcast packets through the documented Socket.IO packet hook', async () => {
    const got: number[] = [];
    const sent: any[] = [];
    const fakeSocket = { packet(packet: any) { sent.push(packet); } };
    const order = new SocketDeliveryOrder(0, x => got.push(x.seq));
    const restore = interceptBallPackets(fakeSocket, 'm', order);
    fakeSocket.packet({ type: 2, data: ['ball', { matchId: 'm', seq: 2 }] });
    fakeSocket.packet({ type: 2, data: ['chat', { text: 'x' }] });
    await order.replay(async () => ({ deliveries: [d(1)], hasMore: false }));
    expect(got).toEqual([1, 2]);
    expect(sent).toEqual([{ type: 2, data: ['chat', { text: 'x' }] }]);
    restore();
  });
});
