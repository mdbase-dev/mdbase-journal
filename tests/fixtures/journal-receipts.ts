import type {MdbaseApplicationConnection} from "@mdbase-dev/sdk";

/** The native await RPC can return a receipt with only mutation metadata. */
export function metadataOnlyReceipts(records: MdbaseApplicationConnection["records"], {maxWaitMs, localOnly = false}: {maxWaitMs?: number; localOnly?: boolean} = {}): void {
  const awaitReceipt = records.awaitReceipt.bind(records);
  records.awaitReceipt = async (mutation, options) => {
    const wait = maxWaitMs === undefined ? options : {...options, timeoutMs: Math.min(options?.timeoutMs ?? maxWaitMs, maxWaitMs)};
    const {records: _, seq, ...metadata} = await awaitReceipt(mutation, wait);
    return localOnly || seq === undefined ? metadata : {...metadata, seq};
  };
}
