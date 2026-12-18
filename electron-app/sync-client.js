// sync-client.js — the app's reader of openmeetings.ai's /api/sync room
// state: the shared whiteboard, the presence roster, and any bot-role entries
// for this bot to speak.
//
// It never uploads what other people in the call say. Their speech (captions,
// or on-device transcription) goes to the local server only. An early version
// posted Web Speech transcripts here; that path was removed.
//
// The room ID is the Google Meet code (e.g., "abc-defg-hij").

class SyncClient {
  // 5 consecutive failed polls (~5s) before we call the board unreadable.
  static READ_FAILURE_THRESHOLD = 5;

  constructor(config = {}) {
    this.baseUrl = config.baseUrl || 'https://openmeetings.ai';
    this.botName = config.botName || 'AI Assistant';
    this.roomId = config.roomId || null;
    this.lastPollTime = null; // ISO timestamp for incremental polling
    this.pollInterval = null;
    this.pollIntervalMs = config.pollIntervalMs || 1000;
    this.isPolling = false;
    this.onWhiteboardUpdate = config.onWhiteboardUpdate || null; // callback(whiteboard)
    // The room's presence list, as the sync server sees it. This is the only
    // roster that spans app instances: every bot posts its own presence to the
    // website, but each bot's LOCAL members list is written solely by posts to
    // its own local server, so it never contains a peer. Without this the
    // barge-in check cannot tell a bot interrupter from a human one and yields
    // to other bots as if they were people. callback(members)
    this.onMembers = config.onMembers || null;
    // #221: called when room-state reads start or stop failing.
    // callback({ healthy, status, consecutive })
    this.onReadHealthChange = config.onReadHealthChange || null;
    this.lastWhiteboardVersion = null;
    this.getAuthCookie = config.getAuthCookie || null; // async () => "cookie_value" or null
    // #976: told whether the website will host this room. false means it
    // refused (not signed in), and the app draws the board itself.
    // callback(roomId, hosted)
    this.onRoomHosted = config.onRoomHosted || null;
  }

  _reportHosted(hosted) {
    if (!this.onRoomHosted) return;
    try { this.onRoomHosted(this.roomId, hosted); } catch (err) { console.warn('[sync] onRoomHosted failed:', err.message); }
  }

  updateConfig(config) {
    if (config.baseUrl) this.baseUrl = config.baseUrl;
    if (config.botName) this.botName = config.botName;
    if (config.roomId && config.roomId !== this.roomId) {
      this.roomId = config.roomId;
      this.lastWhiteboardVersion = null;
    }
    if (config.onWhiteboardUpdate) this.onWhiteboardUpdate = config.onWhiteboardUpdate;
    if (config.onMembers) this.onMembers = config.onMembers;
    if (config.onReadHealthChange) this.onReadHealthChange = config.onReadHealthChange;
  }

  // Extract Meet code from a Google Meet URL
  static extractMeetCode(url) {
    const match = url.match(/meet\.google\.com\/([a-z]+-[a-z]+-[a-z]+)/);
    return match ? match[1] : null;
  }

  // Create a room on openmeetings.ai for this Meet code
  async ensureRoom() {
    if (!this.roomId) {
      console.error('[sync] No room ID set');
      return false;
    }

    try {
      const headers = { 'Content-Type': 'application/json' };
      // In Electron, pass the auth cookie for room creation
      if (this.getAuthCookie) {
        const cookie = await this.getAuthCookie();
        if (cookie) headers['Cookie'] = `vc_session=${cookie}`;
      }
      const resp = await fetch(`${this.baseUrl}/api/rooms/create`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ roomId: this.roomId }),
      });

      if (resp.ok) {
        console.log('[sync] Room created:', this.roomId);
        this._reportHosted(true);
        return true;
      }

      const data = await resp.json().catch(() => ({}));

      // Room already exists — that's fine
      if (resp.status === 409 || data.error?.includes('already exists')) {
        console.log('[sync] Room already exists:', this.roomId);
        this._reportHosted(true);
        return true;
      }

      // Auth required
      if (resp.status === 401) {
        console.warn('[sync] Not authenticated. User needs to log in to', this.baseUrl,
          '(the app draws this room\'s whiteboard itself)');
        this._reportHosted(false);
        return false;
      }

      console.error('[sync] Failed to create room:', resp.status, data);
      return false;
    } catch (err) {
      console.error('[sync] Network error creating room:', err.message);
      return false;
    }
  }

  // Poll the room state: whiteboard version, presence, and read health.
  async poll() {
    if (!this.roomId) return;

    try {
      const sinceParam = this.lastPollTime ? `?since=${this.lastPollTime}` : '';
      const resp = await fetch(`${this.baseUrl}/api/sync/${this.roomId}${sinceParam}`);

      if (!resp.ok) {
        if (resp.status !== 404) {
          console.error('[sync] Poll failed:', resp.status);
          // #221: this poll reads the SAME room state the whiteboard viewer
          // reads. When it fails, nobody in the room can see the board — and on
          // Aug 1 that went on for a whole call while this line logged to a
          // console nobody was watching. Escalate instead.
          this._noteReadFailure(resp.status);
        }
        return;
      }
      this._noteReadSuccess();

      const data = await resp.json();
      this.lastPollTime = data.asOf;

      const whiteboard = data.whiteboard;
      if (whiteboard && typeof whiteboard.version === 'number') {
        const versionChanged = this.lastWhiteboardVersion === null ||
          whiteboard.version > this.lastWhiteboardVersion;
        this.lastWhiteboardVersion = whiteboard.version;
        if (versionChanged && this.onWhiteboardUpdate) {
          this.onWhiteboardUpdate(whiteboard);
        }
      }

      // Presence rides along on the poll we are already making — no new
      // endpoint and no new timer.
      if (Array.isArray(data.members) && this.onMembers) {
        this.onMembers(data.members);
      }

      // Transcript entries in the room state are deliberately ignored here. The
      // bot speaks only what its own agent sends to the local API (speak), which
      // carries the local token. Nothing read from the room is ever spoken: the
      // room is shared state that other parties can write to.
    } catch (err) {
      console.error('[sync] Poll error:', err.message);
    }
  }

  // Start polling the room state
  // Reads are healthy until proven otherwise, and it takes a RUN of failures to
  // count: at a 1s poll a single blip is meaningless, and crying wolf mid-call is
  // its own harm. 5 consecutive ≈ 5s of genuine unavailability.
  //
  // 404 never reaches here — that is "room gone / not signed in", which has its
  // own handling and is not an outage.
  _noteReadFailure(status) {
    this._readFailures = (this._readFailures || 0) + 1;
    if (this._readFailures < SyncClient.READ_FAILURE_THRESHOLD) return;
    if (this.readHealthy === false) return;   // already reported; don't repeat
    this.readHealthy = false;
    if (this.onReadHealthChange) {
      this.onReadHealthChange({ healthy: false, status, consecutive: this._readFailures });
    }
  }

  _noteReadSuccess() {
    this._readFailures = 0;
    if (this.readHealthy === false && this.onReadHealthChange) {
      this.onReadHealthChange({ healthy: true, status: 200, consecutive: 0 });
    }
    this.readHealthy = true;
  }

  startPolling() {
    if (this.isPolling) return;
    this.isPolling = true;
    console.log('[sync] Starting poll loop for room:', this.roomId);

    // Do an initial poll
    this.poll();

    this.pollInterval = setInterval(() => this.poll(), this.pollIntervalMs);
  }

  stopPolling() {
    this.isPolling = false;
    if (this.pollInterval) {
      clearInterval(this.pollInterval);
      this.pollInterval = null;
    }
    console.log('[sync] Stopped polling');
  }
}

if (typeof globalThis !== 'undefined') {
  globalThis.SyncClient = SyncClient;
}
