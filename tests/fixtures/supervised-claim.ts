import { Store } from "../../server/store";
import { SupervisedStore } from "../../server/supervised-store";

const [file, queueId, objectiveId] = process.argv.slice(2);
const store = new Store(file);
const db = new SupervisedStore(store);
const queue = db.queue(queueId), objective = db.objective(objectiveId);
const claimed = db.claim(queue, objective);
process.send?.({ claimed });
process.once("message", () => {
  if (claimed) db.release(queue, objective);
  store.close();
  process.disconnect?.();
});
