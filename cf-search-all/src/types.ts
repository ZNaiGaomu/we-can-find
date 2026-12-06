export interface Env {
  AUTH_DB: D1Database;
  ASSETS: Fetcher;
  JWT_SECRET?: string;
}

export interface UserRow {
  id: number;
  username: string;
  password_hash: string;
  second_password_hash: string;
  created_at: string;
  last_login_at: string;
}

export interface PublicUser {
  id: number;
  username: string;
  created_at: string;
  last_login_at?: string;
  token?: string;
}

export interface ModelProfile {
  id?: string;
  name?: string;
  provider: string;
  base_url?: string;
  api_key?: string;
  model: string;
  role_text?: boolean;
  role_vision?: boolean;
  is_primary?: boolean;
  collab_enabled?: boolean;
  context_window?: number;
}

export interface ConversationTurn {
  question: string;
  answer: string;
}

export interface NormalizedSettings {
  llm_provider: string;
  llm_base_url: string;
  llm_api_key: string;
  llm_model: string;
  collab_mode: string;
  models_json: string;
}

export interface QueryPlan {
  intent_summary: string;
  zh_queries: string[];
  xhs_queries: string[];
  en_queries: string[];
  en_query: string;
  core_tokens: string[];
  subject_anchors: string[];
  topic_anchors: string[];
  exclude_terms: string[];
  must_match_any: string[];
}

export interface ThreadReply {
  floor_number?: number;
  floor_label: string;
  author: string;
  content: string;
  votes?: string;
  direct_url?: string;
}

export interface CollectedThread {
  forum_id?: number | null;
  forum_name: string;
  title: string;
  url: string;
  author?: string;
  question_content?: string;
  replies: ThreadReply[];
  tags?: string;
}

export interface CitationCard {
  index: number;
  forum_id?: number | null;
  forum_name: string;
  thread_title: string;
  thread_url: string;
  question_content: string;
  floor_label: string;
  reply_author: string;
  reply_content: string;
  votes: string;
  direct_url: string;
}

export interface ForumConfig {
  id: number;
  name: string;
  source_type?: string;
  base_url: string;
  search_url_template?: string;
  lang?: string;
  requires_login?: number | boolean;
  enabled?: number | boolean;
  max_results?: number;
  config_json?: string;
  notes?: string;
}

export interface SourceReceipt {
  forum_id: number;
  forum_name: string;
  count: number;
  target: number;
  raw_fetched: number;
  note: string;
}

export interface AttachmentItem {
  id?: string;
  filename: string;
  size?: number;
  kind: "image" | "doc" | "video";
  mime?: string;
  b64?: string;
  text?: string;
}
