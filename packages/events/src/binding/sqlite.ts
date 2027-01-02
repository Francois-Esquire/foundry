import { commitEffects } from "@foundry/lib/sqlite";
import { EventChannel, type Fact, RECORD } from "../binding";

export class SqliteEvents extends EventChannel {
  async record(
    transaction: object,
    facts: readonly Fact[] | undefined,
    scope?: string
  ): Promise<void> {
    const pending = this.recorder?.[RECORD].prepare(
      this.source,
      scope ?? this.scope,
      facts ?? []
    );
    if (!pending) {
      return;
    }
    const effects = commitEffects(transaction);
    if (!effects) {
      throw new Error("Missing transaction commit effects");
    }
    await pending.persist?.(transaction);
    effects.afterCommit(() => {
      pending.commit();
      return Promise.resolve();
    });
  }
}
