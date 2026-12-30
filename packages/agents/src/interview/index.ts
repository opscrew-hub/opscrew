/** Interview phase: questions that cannot be inferred, answers → `opscrew/requirements.yaml`. */
export {
  isOwnHardwareProvider,
  parseMoney,
  resolveChosenProvider,
  skippedQuestionIdsForProvider,
  targetNeedsBudget,
  targetNeedsDomain,
  targetNeedsRegion,
} from "./answers";
export {
  buildComponentQuestions,
  type ComponentQuestion,
  componentAnswerLines,
  hostedAdditions,
} from "./components";
export { splitFollowUps } from "./follow-ups";
export { HOSTING_FIELDS, type HostingAnswers, type HostingQuestion } from "./hosting";
export {
  buildKubernetesQuestions,
  KUBERNETES_FIELDS,
  type KubernetesAnswers,
  type KubernetesInterviewOptions,
  type KubernetesQuestion,
  type KubernetesQuestionContext,
  kubernetesQuestionContext,
} from "./kubernetes";
export {
  answersToOwnServer,
  askAdvancedServerQuestions,
  askEssentialServerQuestions,
  buildServerQuestions,
  ESSENTIAL_SERVER_IDS,
  type OwnServerAnswers,
  recordOwnServerAnswers,
  SERVER_FIELDS,
} from "./own-server";
export {
  buildPortainerQuestions,
  CHECK_PORTAINER_CERTIFICATE,
  type ConfirmPortainerCertificate,
  NEW_CERTIFICATE_WARNING,
  PORTAINER_FIELDS,
  type PortainerAccess,
  type PortainerAnswers,
  PortainerCertificateError,
  type PortainerEnvironment,
  type PortainerInterviewOptions,
} from "./portainer";
export { createPortainerAccess } from "./portainer-access";
export {
  ADVANCED_QUESTION_IDS,
  type AdvancedConfirmQuestion,
  asksDataCriticality,
  BENCHMARK_ID,
  BENCHMARK_INTERNET_ID,
  BENCHMARK_QUESTIONS,
  buildQuestions,
  CUSTOMIZE_ADVANCED_ID,
  customizeAdvancedQuestion,
  defaultAdvancedAnswers,
  encryptDataQuestion,
  type InterviewAnswers,
  inferredAnswers,
  storesData,
} from "./questions";
export {
  type InterviewOptions,
  type InterviewResult,
  portainerAnswers,
  runInterview,
  withPlanSettings,
} from "./run";
