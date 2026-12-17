'use strict';
// Webhook payload formatting for alert channels.
// - '' / 'json' : send the full structured alert payload as-is (generic webhooks, relay, n8n...)
// - 'discord'   : Discord webhooks expect { content } (max 1900 chars of text)
// - 'slack'     : Slack incoming webhooks expect { text }
// Never adds credentials; the caller supplies URL/token from environment.
function formatPayload(payload, format) {
  const f = String(format || '').trim().toLowerCase();
  if (f === 'discord' || f === 'slack') {
    const severity = payload && payload.severity ? String(payload.severity).toUpperCase() : 'ALERT';
    const title = payload && payload.title ? String(payload.title) : (payload && payload.event) || 'SOCIA alert';
    const body = payload && payload.body ? String(payload.body) : '';
    const text = `[${severity}] ${title}\n${body}`.trim().slice(0, f === 'discord' ? 1900 : 3800);
    return f === 'discord' ? { content: text } : { text };
  }
  return payload;
}
module.exports = { formatPayload };
