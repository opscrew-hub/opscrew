/** Feature 079: `opscrew start`, `opscrew stop` and `opscrew restart`. */
export {
  type AppControlHashInput,
  type AppControlRequestInput,
  type AppControlSelection,
  type AppControlStepsPlan,
  type AppControlVerb,
  appControlHash,
  appControlRequest,
  isAppControlRequest,
  isDataService,
  type PlannedContainer,
  type ServerControlAction,
  selection,
  servicesByServer,
  steps,
  targetRefusal,
} from "./plan";
