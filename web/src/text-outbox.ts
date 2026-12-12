import { sha256Hex } from '@activity-logger/core';

export class TextOutbox {
  private ready = false;
  private flight?: { id?: string };
  private readonly queue: number[][];
  private readonly transmit: (bytes: Uint8Array) => void;

  constructor(queue: number[][], transmit: (bytes: Uint8Array) => void) {
    this.queue = queue;
    this.transmit = transmit;
  }

  disconnect() {
    this.ready = false;
    this.flight = undefined;
  }

  connected() {
    this.ready = true;
    return this.send();
  }

  async send() {
    const head = this.queue[0];
    if (!this.ready || this.flight || !head) return;
    // Reserve the head before hashing. A reconnect can supersede this
    // attempt while Web Crypto is still working.
    const flight: { id?: string } = {};
    this.flight = flight;
    const id = 'ws:' + (await sha256Hex(head.join(',')));
    if (this.flight !== flight) return;
    flight.id = id;
    this.transmit(Uint8Array.from(head));
  }

  acknowledge(id: string) {
    if (!id || this.flight?.id !== id) return false;
    this.flight = undefined;
    this.queue.shift();
    return true;
  }
}
