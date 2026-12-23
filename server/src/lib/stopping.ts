/**
 * Whether this server has been told to stop. Stopping its services takes a while, and a turn whose engine goes away
 * in that time ends with an error; nothing that ends after this point says anything about the work itself.
 */
let stopping = false;
export const markStopping = () => { stopping = true; };
export const isStopping = () => stopping;
