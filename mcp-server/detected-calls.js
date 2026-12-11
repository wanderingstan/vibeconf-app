// detected-calls.js: what get_room_info says when the app is not in a call.
//
// Pure, so the wording is unit-tested (tests/detected-calls.test.mjs).
//
// The bug this replaces: get_room_info asked ONE bot, the one this session's
// config pins (usually the default profile on 7865), for the call links it had
// found in the browser. When that bot was not running the request failed, the
// failure was swallowed, and the answer was "No Google Meet URLs detected in
// browser tabs." The app window was showing the link at that very moment,
// because the browser scan belongs to the launcher (supervisor), not to any
// one bot. So an agent told to join "the call I'm in" stopped and asked for a
// link the app already had.
//
// Now the launcher's own list is consulted too, and a bot that did not answer
// is reported as not answering, not as having found nothing.

/**
 * @param {object} p
 * @param {string} p.baseUrl  the app instance this session talks to
 * @param {{reachable: boolean, urls?: string[], localServerUrl?: string|null, profile?: string|null}} p.base
 *        what that instance said (reachable:false if it did not answer)
 * @param {{scanning?: boolean, meetUrls?: string[], slackHuddleUrl?: string|null}|null} p.supervisor
 *        the launcher's /api/detected-calls answer, or null if there is no launcher
 * @param {Array<{profile?: string, botName?: string, port?: number, callStatus?: string|null, roomId?: string|null}>|null} p.instances
 *        running bots (only looked up when the pinned one did not answer)
 * @returns {string}
 */
export function describeNoCall({ baseUrl, base, supervisor, instances }) {
  const urls = [];
  const add = (u) => { if (u && !urls.includes(u)) urls.push(u); };
  for (const u of base?.urls || []) add(u);
  for (const u of supervisor?.meetUrls || []) add(u);
  const slack = supervisor?.slackHuddleUrl || null;

  // The two opening phrases are load-bearing: join-call-skill.md tells agents
  // to look for them. Keep them word for word.
  let text;
  if (urls.length > 0) {
    text = `Not in a call. Detected Google Meet URLs:\n${urls.map((u) => `  - ${u}`).join('\n')}`;
    if (slack) text += `\nDetected Slack huddle: ${slack}`;
    text += '\n\nUse the meet code from one of these URLs as room_id.';
  } else if (slack) {
    text = `Not in a call. No Google Meet URLs detected in browser tabs.\nDetected Slack huddle: ${slack}\n\n`
      + 'Pass that URL to join_call as room_id.';
  } else {
    text = 'Not in a call. No Google Meet URLs detected in browser tabs.';
    // The launcher says scanning:false when it could not look (e.g. no
    // Automation permission). An empty list then means "unknown", not "none".
    if (supervisor && supervisor.scanning === false) {
      text += ' (The app\'s browser scan is not running, so it may simply not have looked.)';
    }
    if (!base?.reachable && !supervisor) {
      text += ' Nothing could be checked: neither the bot nor the app\'s launcher answered.';
    }
    text += ' Ask the user for the call link.';
  }

  if (base?.reachable) {
    if (base.localServerUrl) {
      text += `\n\nLocal server: ${base.localServerUrl} (MCP base URL for this app instance)`;
      if (base.profile) text += `\nProfile: ${base.profile}`;
    }
    return text;
  }

  text += `\n\nNote: the bot this session is set to use (${baseUrl}) did not answer, so it is probably not running.`;
  if (instances && instances.length > 0) {
    const list = instances.map((i) => {
      const name = i.botName ? `"${i.botName}"` : 'unnamed';
      const where = i.roomId ? ` in ${i.roomId}` : '';
      return `  - ${i.profile || 'default'}: bot ${name}, port ${i.port}, ${i.callStatus || 'unknown status'}${where}`;
    }).join('\n');
    text += `\nRunning bots:\n${list}\njoin_call's bot_name picks one by profile name.`;
  } else if (instances) {
    text += '\nNo bots are running. Start one before joining (see the join-call skill).';
  }
  return text;
}
