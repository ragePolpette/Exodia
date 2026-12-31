import { createMemoryRecord, isDryRunRecord, normalizeMemoryRecord } from "../contracts/memory-record.js";

export class TicketMemoryAdapter {
  constructor(store) {
    this.store = store;
    this.kind = "file";
  }

  async listRecords() {
    const records = await this.store.list();
    return records.map(normalizeMemoryRecord);
  }

  /** Called by real runs: otherwise a ticket planned in a dry run would count as done forever. */
  async forgetDryRuns() {
    const records = await this.listRecords();
    const kept = records.filter((record) => !isDryRunRecord(record));
    if (kept.length < records.length) {
      await this.store.saveAll(kept);
    }
  }

  async upsertRecords(records) {
    const current = await this.listRecords();
    const byTicket = new Map(current.map((record) => [record.ticket_key, record]));

    for (const record of records) {
      const normalized = createMemoryRecord(record);
      byTicket.set(normalized.ticket_key, {
        ...byTicket.get(normalized.ticket_key),
        ...normalized
      });
    }

    const merged = [...byTicket.values()].sort((left, right) =>
      left.ticket_key.localeCompare(right.ticket_key)
    );

    await this.store.saveAll(merged);
    return merged;
  }
}
