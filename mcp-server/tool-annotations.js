// MCP tool annotations (#982): a human title for every tool, plus the hints MCP
// directories check (readOnlyHint, destructiveHint, idempotentHint,
// openWorldHint). server.js applies them to its own tools, and the hosted
// gateway (private, openmeetings-web gateway/) applies them to the tools it passes
// through, so a bot running an older app still gets them remotely.
//
// What the hints mean here:
// - readOnlyHint: only looks (at the call, the board, the logs); changes nothing.
// - destructiveHint: ends or throws away something that can't be got back
//   (leaving the call, releasing the session, running arbitrary page script).
//   Per the spec it defaults to true for tools that aren't read-only, so every
//   tool that changes something says false here unless it really is destructive.
// - idempotentHint: calling it twice with the same arguments does no more than once.
// - openWorldHint: reaches other people or the web (the call, a page);
//   false for lookups inside the app.

const look = (title, openWorldHint = true) => ({ title, readOnlyHint: true, openWorldHint });
const act = (title, { destructive = false, idempotent = false, openWorld = true } = {}) =>
  ({ title, readOnlyHint: false, destructiveHint: destructive, idempotentHint: idempotent, openWorldHint: openWorld });

export const TOOL_ANNOTATIONS = {
  // Joining and leaving
  get_room_info: look("Get call info", false),
  list_call_instances: look("List bots", false),
  call_status: look("Call status", false),
  join_call: act("Join a call"),
  start_call: act("Start a new Google Meet"),
  leave_call: act("Leave the call", { destructive: true, idempotent: true }),
  end_session: act("Finish after-call work", { destructive: true, idempotent: true, openWorld: false }),

  // Listening and talking
  wait_for_speech: look("Listen for speech"),
  read_transcripts: look("Read the transcript"),
  speak: act("Speak in the call"),
  brief: act("Brief the voice model", { openWorld: false }),
  bank_probe: act("Queue a short interjection"),
  hold_voice: act("Hold the voice for a moment", { idempotent: true }),
  read_chat: look("Read the call chat"),
  send_chat: act("Send a chat message"),
  play_audio: act("Play an audio file in the call"),
  play_sound: act("Play a sound in the call"),

  // How the bot looks and behaves
  set_avatar_emoji: act("Set the avatar face", { idempotent: true }),
  set_camera: act("Turn the camera on or off", { idempotent: true }),
  set_mode: act("Set the bot's mode", { idempotent: true }),
  set_voice: act("Set the bot's voice", { idempotent: true, openWorld: false }),
  set_caption_language: act("Set the caption language", { idempotent: true }),
  list_voices: look("List voices", false),
  suggest_bot_names: look("Suggest bot names", false),
  list_preferences: look("List preferences", false),
  set_preference: act("Set a preference", { idempotent: true, openWorld: false }),
  get_working_memory: look("Read working memory", false),
  post_understanding: act("Update working memory", { idempotent: true, openWorld: false }),

  // Whiteboard
  update_whiteboard: act("Update the whiteboard"),
  read_whiteboard: look("Read the whiteboard"),
  set_whiteboard_style: act("Style the whiteboard", { idempotent: true }),
  list_visual_assets: look("List visual assets", false),
  list_fonts: look("List fonts", false),

  // Screen sharing
  start_share: act("Start screen sharing", { idempotent: true }),
  share_whiteboard: act("Share the whiteboard", { idempotent: true }),
  share_tab: act("Share a browser tab", { idempotent: true }),
  stop_sharing: act("Stop screen sharing", { idempotent: true }),
  load_url: act("Show a web page"),
  reload_share: act("Reload the shared page", { idempotent: true }),
  scroll_share: act("Scroll the shared page"),
  set_share_size: act("Resize the shared window", { idempotent: true }),
  set_share_title_bar: act("Show or hide the share title bar", { idempotent: true }),
  set_share_audio: act("Turn share audio on or off", { idempotent: true }),
  click_share: act("Click in the shared page"),
  type_share: act("Type in the shared page"),
  eval_share: act("Run script in the shared page", { destructive: true }),
  inspect_dom: look("Inspect the shared page"),
  find_share_element: look("Find an element in the shared page"),
  read_share_console: look("Read the shared page's console"),
  read_share_network: look("Read the shared page's network log"),
  get_shared_screenshot: look("Screenshot the shared screen"),
  get_call_screenshot: look("Screenshot the call"),

  // Recording
  start_recording: act("Start recording", { idempotent: true }),
  stop_recording: act("Stop recording", { idempotent: true }),

  // Logs
  get_session_log: look("Read the session log", false),
  get_call_log: look("Read the call log", false),
  list_log_instances: look("List log files", false),
};
