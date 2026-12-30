export {
  type MailRecordOptions,
  type MailRecordResult,
  type MailRecordServices,
  parseDkim,
  setMailRecord,
} from "./dns";
export {
  isMailTestRequest,
  type MailTestOptions,
  type MailTestResult,
  mailTestText,
  parseMailVariables,
  sendMailTest,
} from "./send-test";
