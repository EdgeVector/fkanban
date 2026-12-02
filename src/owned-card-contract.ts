import type { NodeClient } from "./client.ts";

// The app API writes a list of records as one atomic commit. Each `replace` or `delete`
// names the revision it read, so a competing write refuses the whole list. This is the
// atomic guarded batch that the create-only and guarded flows rely on. The client always
// has it when it can write a list.
export async function ownedCardBatchSupported(node: NodeClient): Promise<boolean> {
  return typeof node.updateRecords === "function";
}
