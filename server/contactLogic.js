const EMAIL_PATTERN = /^\S+@\S+\.\S+$/;

// Control characters become spaces; a multiline field (the message) keeps
// its line breaks, which are safe in the plain-text body.
/* eslint-disable no-control-regex -- removing control characters is the point */
const CONTROL = /[\u0000-\u001f\u007f]/g;
const CONTROL_EXCEPT_NEWLINE = /[\u0000-\u0009\u000b-\u001f\u007f]/g;
/* eslint-enable no-control-regex */

function field(body, names, limit, { multiline = false } = {}) {
  for (const name of names) {
    const value = body?.[name];
    if (typeof value !== 'string') continue;
    const cleaned = multiline
      ? value.replace(/\r\n?/g, '\n').replace(CONTROL_EXCEPT_NEWLINE, ' ').trim().slice(0, limit)
      : value.replace(CONTROL, ' ').trim().slice(0, limit);
    if (cleaned) return cleaned;
  }
  return '';
}

export function readContactInquiry(body) {
  const name = field(body, ['Name', 'name'], 120);
  const email = field(body, ['Email', 'email'], 254).toLowerCase();
  if (!name) return { error: 'Enter your name.' };
  if (!email || !EMAIL_PATTERN.test(email)) return { error: 'Enter a valid email address.' };

  return {
    value: {
      name,
      email,
      organization: field(body, ['Organization', 'School / Team', 'School, team or organization', 'School/team/organization', 'organization'], 180),
      role: field(body, ['Role', 'I run a…', 'role'], 80),
      topic: field(body, ['Topic', 'What can we help with?', 'What can we help with', 'topic'], 120),
      message: field(body, ['Message', 'message'], 5000, { multiline: true }),
      page: field(body, ['Page', 'page'], 300),
    },
  };
}

export function contactEmailText(inquiry) {
  return [
    `Name: ${inquiry.name}`,
    `Email: ${inquiry.email}`,
    `Organization: ${inquiry.organization || 'Not provided'}`,
    `Role: ${inquiry.role || 'Not provided'}`,
    `Topic: ${inquiry.topic || 'Not provided'}`,
    `Page: ${inquiry.page || 'Not provided'}`,
    '',
    'Message:',
    inquiry.message || 'No message provided.',
  ].join('\n');
}
