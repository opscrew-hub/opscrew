/**
 * MongoDB's replica set of one member, which transactions (and so Prisma) need: its name, which an
 * address can ask for, and what starts it. `member` is the name the server knows itself by.
 */
export const MONGODB_REPLICA_SET = "rs0";
export const mongodbInitiate = (member: string) =>
  `rs.initiate({ _id: "${MONGODB_REPLICA_SET}", members: [{ _id: 0, host: "${member}" }] })`;
