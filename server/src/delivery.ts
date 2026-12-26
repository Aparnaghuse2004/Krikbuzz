export type BallDelivery = { seq: number; [key: string]: unknown };
export type RecoveryFetch<T> = (after: number, through: number) => Promise<T[]>;

export type PacketSocket = { packet: (packet: any, options?: any) => void };

/**
 * Socket.IO's public outgoing listeners observe packets after emission and cannot
 * hold room broadcasts. Room broadcasts (including Redis adapter deliveries) are
 * routed through Socket.packet, so this narrowly wraps that method to serialize
 * only this socket's `ball` event. Keep the original method bound to the socket.
 */
export function interceptBallPackets<T extends BallDelivery>(socket: PacketSocket, matchId: string, order: SocketDeliveryOrder<T>) {
  const rawPacket = socket.packet.bind(socket);
  socket.packet = (packet: any, options?: any) => {
    if (packet.type === 2 && packet.data?.[0] === 'ball' && packet.data[1]?.matchId === matchId) {
      order.accept(packet.data[1]);
      return;
    }
    rawPacket(packet, options);
  };
  return () => { socket.packet = rawPacket; };
}

/** Orders one socket's replay/live deliveries and repairs observed sequence gaps. */
export class SocketDeliveryOrder<T extends BallDelivery> {
  private last: number;
  private replaying = true;
  private closed = false;
  private generation = 0;
  private recovering = false;
  private readonly buffered = new Map<number, T>();
  private readonly livePending = new Map<number, T>();

  constructor(
    since: number,
    private readonly emit: (delivery: T) => void,
    private readonly fetchMissing?: RecoveryFetch<T>,
    private readonly onRecoveryError: (error: unknown) => void = () => undefined,
  ) {
    this.last = since;
  }

  accept(delivery: T) {
    if (this.closed || !Number.isSafeInteger(delivery.seq) || delivery.seq <= this.last) return;
    if (this.replaying) {
      if (!this.buffered.has(delivery.seq)) this.buffered.set(delivery.seq, delivery);
      return;
    }
    if (!this.livePending.has(delivery.seq)) this.livePending.set(delivery.seq, delivery);
    this.drainLive();
  }

  async replay(fetchPage: (cursor: number) => Promise<{ deliveries: T[]; hasMore: boolean }>) {
    let cursor = this.last;
    while (!this.closed) {
      const page = await fetchPage(cursor);
      if (this.closed) return;
      for (const delivery of [...page.deliveries].sort((a, b) => a.seq - b.seq)) this.acceptReplay(delivery);
      if (!page.hasMore) break;
      const next = page.deliveries.at(-1)?.seq;
      if (next === undefined || next <= cursor) throw new Error('Replay page did not advance');
      cursor = next;
    }
    if (!this.closed) this.flush();
  }

  /** Explicit retry hook for callers that want to retry a failed gap immediately. */
  retryRecovery() {
    this.drainLive();
  }

  /** Invalidates in-flight recovery results and releases all queued deliveries. */
  close() {
    this.closed = true;
    this.generation++;
    this.buffered.clear();
    this.livePending.clear();
  }

  private acceptReplay(delivery: T) {
    if (this.closed || delivery.seq <= this.last) return;
    this.last = delivery.seq;
    this.emit(delivery);
  }

  private flush() {
    for (const delivery of this.buffered.values()) {
      if (delivery.seq > this.last && !this.livePending.has(delivery.seq)) this.livePending.set(delivery.seq, delivery);
    }
    this.buffered.clear();
    this.replaying = false;
    this.drainLive();
  }

  private drainLive() {
    if (this.closed) return;
    while (this.livePending.has(this.last + 1)) {
      const delivery = this.livePending.get(this.last + 1)!;
      this.livePending.delete(delivery.seq);
      this.last = delivery.seq;
      this.emit(delivery);
    }
    if (!this.replaying && !this.recovering && this.fetchMissing && this.livePending.size) {
      const nextAvailable = Math.min(...this.livePending.keys());
      if (nextAvailable > this.last + 1) void this.recoverGap(nextAvailable - 1);
    }
  }

  private async recoverGap(through: number) {
    if (this.recovering || this.closed || !this.fetchMissing) return;
    this.recovering = true;
    const generation = this.generation;
    const after = this.last;
    try {
      const recovered = await this.fetchMissing(after, through);
      if (this.closed || generation !== this.generation) return;
      for (const delivery of [...recovered].sort((a, b) => a.seq - b.seq)) {
        if (delivery.seq > this.last && !this.livePending.has(delivery.seq)) this.livePending.set(delivery.seq, delivery);
      }
      this.recovering = false;
      this.drainLive();
    } catch (error) {
      if (!this.closed && generation === this.generation) this.onRecoveryError(error);
      this.recovering = false;
    }
  }
}
