/** Every app.* key on a wide event, declared once. Add a line here in the same change as a new field. */
export interface EventFields {
  "app.mcp.tool": string;
  "app.mcp.transport": "stdio" | "http";
  "app.mcp.client_name": string;
  "app.mcp.tool_error": boolean;
  "app.mcp.session_count": number;
  /** Role of the folder a tool touched (inbox, sent, all, ...). Never the folder name: it can be personal. */
  "app.mail.folder_role": string;
  "app.mail.result_count": number;
  "app.mail.truncated": boolean;
  "app.mail.has_cursor": boolean;
  "app.mail.error_code": string;
  "app.mail.draft_saved": boolean;
  "app.bridge.login_step": string;
  "app.bridge.login_result": string;
  "app.bridge.restart_count": number;
  "app.bridge.state": string;
  "app.oauth.client_id": string;
  "app.auth.step": string;
  "app.auth.result":
    | "ok"
    | "bad_password"
    | "rate_limited"
    | "expired_request"
    | "proton_step"
    | "proton_error"
    | "bridge_unavailable";
  "app.error.code": string;
  "error.type": string;
}
