// Test entry point only. Interrupt delivery once after SQL commits and
// before peers are notified or the durable outbox is acknowledged.
import { TextStreamDurableObject as Stream } from '../src/text-stream-do';
export { default, UiPresenceDurableObject, TenantSyncDurableObject, Step0TextStreamDurableObject } from '../src/index';

export class TextStreamDurableObject extends Stream {
  async publishCommit(store, job, seq) {
    if (job.receipt.operation_id === 'overlap' && !(await this.ctx.storage.get('interrupted'))) {
      await this.ctx.storage.put('interrupted', true);
      throw Error('Interrupted after commit');
    }
    await super.publishCommit(store, job, seq);
  }
}
