/** `opscrew logs`: the app's log lines on every target. */
export { type KubernetesLogOptions, kubernetesLogs } from "./kubernetes";
export { type LogLine, type LogRead, lineText } from "./lines";
export { type LogOptions, readLogs } from "./read";
export type { LogServices } from "./targets";
