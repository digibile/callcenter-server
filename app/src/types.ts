// Types mirror the official Matama CCaaS API guide (Mordad 1405) and the
// Novatel webhook sample. Fields the guide does not document are optional/unknown.

export type CdrFilter = {
  destination?: string;
  caller?: string;
  queueID?: string;
  from_date: string; // "YYYY-MM-DD HH:mm:ss"
  to_date: string;
  call_type?: string;
};

export type OperatorStatsFilter = {
  destination?: string;
  queueID?: string;
  from_date: string;
  to_date: string;
};

export type MissedCallFilter = {
  call_type?: "in" | "divert" | "internal";
  caller?: string;
  didNumber?: string;
  from_date: string;
  to_date: string;
  limit?: number;
  queueIDFilter?: string[];
  reason?: string[];
  status?: "FollowingUp" | "Followed" | "NotFollowed";
};

export type MissedCallRow = {
  id: { x_cid: string };
  count: number;
  disconnectionCause: string[];
  caller: string;
  call_type: string;
  queueID: string;
  queueName: string;
  didNumber: string;
  setup_time: number; // unix seconds
  missedcall_comment: string | null;
  missedcall_status: string | null;
};

export type MissedCallResponse = {
  TotalCount: { Count: number }[];
  Data: MissedCallRow[];
};

export type Click2DialRequest = {
  from: string; // operator number
  to: string; // customer number
  admin: string; // PBX admin phone the operator belongs to
};

export type VoicemailBox = {
  domain_uuid: string;
  voicemail_uuid: string;
  voicemail_id: string;
  greeting_id?: string;
  voicemail_mail_to: string;
  voicemail_file: string;
  voicemail_enabled: string; // "true" | "false" (string per guide)
};

export type VoicemailMessage = {
  domain_uuid: string;
  voicemail_uuid: string;
  voicemail_message_uuid: string;
  created_epoch: string; // may arrive in exponent form, e.g. "1.780230272e+09"
  caller_id_name: string;
  caller_id_number: string;
  message_length: string; // seconds
};

export type EventType = "ringing" | "answer" | "hangup";
export type CallState = "answered" | "missed" | "unanswered";

// Webhook body as documented. Only callID + eventType are treated as required;
// the guide does not state which fields are mandatory.
export type WebhookPayload = {
  callID: string;
  source?: string;
  destination?: string;
  direction?: "in" | "out";
  linkedId?: string;
  buildSeconds?: number; // spelled "buildSeconds" in the guide
  duration?: number;
  rec_file?: string;
  eventTime?: string; // e.g. "2025-11-16 10:20:00Z"
  endtime?: string;
  eventType: EventType;
  state?: CallState;
};
