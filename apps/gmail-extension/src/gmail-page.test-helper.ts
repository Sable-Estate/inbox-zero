// A made-up page that has the parts of Gmail's compose window the extension
// reads. It is not Gmail: when Gmail changes, only selectors.ts changes.
export function buildGmailPage({
  mailbox = "person@example.com",
  richText = true,
}: {
  mailbox?: string | null;
  richText?: boolean;
} = {}) {
  document.title = mailbox ? `Inbox (2) - ${mailbox} - Gmail` : "Gmail";
  document.body.innerHTML = `
    <div id="inbox">Inbox</div>
    <div id="schedule-menu">
      <div id="schedule-open" role="menuitem" aria-label="Schedule send">Schedule send</div>
      <div id="schedule-choice" role="menuitem" aria-label="Tomorrow morning">Tomorrow morning</div>
      <div id="schedule-pick" role="menuitem" aria-label="Pick date &amp; time">Pick date &amp; time</div>
      <div id="date-picker" role="dialog"><input id="date-field"></div>
      <div id="schedule-confirm" role="button" aria-label="Schedule send">Schedule send</div>
    </div>`;
  return addCompose({ richText });
}

let counter = 0;

export function addCompose({ richText = true }: { richText?: boolean } = {}) {
  counter++;
  const root = document.createElement("div");
  root.setAttribute("role", "dialog");
  root.id = `compose-${counter}`;
  root.innerHTML = `
    ${
      richText
        ? `<div role="textbox" aria-label="Message Body" contenteditable="true"><p>Hello</p></div>`
        : `<textarea aria-label="Message Body" name="body">Hello</textarea>`
    }
    <div role="button" aria-label="Send ‪(Ctrl-Enter)‬">Send</div>
    <div role="button" aria-label="More send options">▾</div>`;
  document.body.appendChild(root);
  return {
    root,
    body: root.querySelector<HTMLElement>(
      '[aria-label="Message Body"]',
    ) as HTMLElement,
    send: root.querySelector<HTMLElement>(
      '[aria-label^="Send"]',
    ) as HTMLElement,
    moreOptions: root.querySelector<HTMLElement>(
      '[aria-label="More send options"]',
    ) as HTMLElement,
  };
}
