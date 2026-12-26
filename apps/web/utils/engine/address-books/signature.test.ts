import { describe, expect, it } from "vitest";
import { linkedinFromSignature } from "./signature";

const mia = "https://www.linkedin.com/in/mia-made-up";

describe("linkedinFromSignature", () => {
  it("signature: own", () => {
    const html = `<div>Hello,<br>Yes, Tuesday.</div><div class="gmail_signature"><div>Mia Made-Up<br><a href="https://www.linkedin.com/in/Mia-Made-Up/?trk=x">LinkedIn</a></div></div>`;
    expect(linkedinFromSignature({ html })).toBe(mia);
  });

  it("signature: quoted (the quoted message's signature is not theirs)", () => {
    const html = `<div>Thanks!</div><div class="gmail_signature">Mia</div><div class="gmail_quote"><blockquote>Sig of another: <a href="https://www.linkedin.com/in/other-person">in</a></blockquote></div>`;
    expect(linkedinFromSignature({ html })).toBeNull();
    const plain =
      "Thanks!\n\nMia\n\nOn Mon, 1 Dec 2026, Other <other@example.invalid> wrote:\n> Best,\n> https://www.linkedin.com/in/other-person\n";
    expect(linkedinFromSignature({ text: plain })).toBeNull();
  });

  it("signature: forwarded", () => {
    const text =
      "FYI\n\nMia\n\n---------- Forwarded message ---------\nFrom: Other <other@example.invalid>\nhttps://www.linkedin.com/in/other-person\n";
    expect(linkedinFromSignature({ text })).toBeNull();
    // Outlook writes the header of the forwarded part, then the part itself
    const html = `<div><div>FYI</div><div id="appendonsend"></div><hr><div id="divRplyFwdMsg">From: Other</div><div>Best, <a href="https://www.linkedin.com/in/other-person">in</a></div></div>`;
    expect(linkedinFromSignature({ html })).toBeNull();
    expect(
      linkedinFromSignature({
        html: "<div>FYI</div><blockquote>https://www.linkedin.com/in/other-person</blockquote>",
      }),
    ).toBeNull();
  });

  it("signature: two addresses", () => {
    const html = `<div class="gmail_signature"><a href="https://www.linkedin.com/in/mia-made-up">Mia</a> and <a href="https://www.linkedin.com/in/jo-made-up">Jo</a></div>`;
    expect(linkedinFromSignature({ html })).toBeNull();
    // the same person twice is one
    expect(
      linkedinFromSignature({
        html: `<div class="gmail_signature"><a href="${mia}">in</a> ${mia}/</div>`,
      }),
    ).toBe(mia);
  });

  it("signature: company page", () => {
    const html = `<div class="gmail_signature"><a href="https://www.linkedin.com/company/made-up-co">Made-Up Co</a></div>`;
    expect(linkedinFromSignature({ html })).toBeNull();
    const withPerson = `<div class="gmail_signature"><a href="https://www.linkedin.com/company/made-up-co">Co</a> <a href="${mia}">Mia</a></div>`;
    expect(linkedinFromSignature({ html: withPerson })).toBe(mia);
  });

  it("signature: wrapped", () => {
    const safe = `https://eur01.safelinks.protection.outlook.com/?url=${encodeURIComponent(mia)}&data=05%7C01&sdata=abc`;
    expect(
      linkedinFromSignature({
        html: `<div class="gmail_signature"><a href="${safe}">LinkedIn</a></div>`,
      }),
    ).toBe(mia);
    const google = `https://www.google.com/url?q=${encodeURIComponent(mia)}&sa=D&source=gmail`;
    expect(
      linkedinFromSignature({
        html: `<div class="gmail_signature"><a href="${google}">LinkedIn</a></div>`,
      }),
    ).toBe(mia);
    // broken over lines inside angle brackets
    expect(
      linkedinFromSignature({
        text: "Best\nMia\n<https://www.linkedin.com/in/mia-\nmade-up>\n",
      }),
    ).toBe(mia);
    // a wrapper around a stranger's site gives nothing
    expect(
      linkedinFromSignature({
        html: `<div class="gmail_signature"><a href="https://www.google.com/url?q=https%3A%2F%2Fexample.invalid%2F">site</a></div>`,
      }),
    ).toBeNull();
  });

  it("signature: plain text", () => {
    expect(
      linkedinFromSignature({
        text: "Hi,\n\nSee you then.\n\n-- \nMia Made-Up\nhttps://de.linkedin.com/in/mia-made-up?trk=1\n",
      }),
    ).toBe(mia);
    const longBody = `${Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n")}\nhttps://www.linkedin.com/in/far-away\n${Array.from({ length: 12 }, (_, i) => `tail ${i}`).join("\n")}`;
    // only the last 12 lines count
    expect(linkedinFromSignature({ text: longBody })).toBeNull();
    expect(linkedinFromSignature({ text: "" })).toBeNull();
    expect(linkedinFromSignature({})).toBeNull();
  });

  it("without a marked signature the last lines of the html count", () => {
    const html = `<div>Thanks,</div><div>Mia<br><a href="${mia}">LinkedIn</a></div><div class="gmail_quote"><blockquote>old <a href="https://www.linkedin.com/in/other">x</a></blockquote></div>`;
    expect(linkedinFromSignature({ html })).toBe(mia);
  });

  it("a reply whose quote cannot be told apart gives nothing", () => {
    // no marker of a quote, but it is a reply: the tail may be someone else's
    const text = `Thanks, see you.\n\n${"filler line\n".repeat(14)}Other Person\nhttps://www.linkedin.com/in/other-person\n`;
    expect(linkedinFromSignature({ text, reply: true })).toBeNull();
    // the same text that is not a reply is read as before
    expect(linkedinFromSignature({ text, reply: false })).toBe(
      "https://www.linkedin.com/in/other-person",
    );
    // a recognised quote is cut, and the own part is read
    const withQuote =
      "Thanks.\nMia https://www.linkedin.com/in/mia-made-up\n\nOn Mon, 1 Dec 2026, Other <o@example.invalid> wrote:\n> hi\n> https://www.linkedin.com/in/other-person\n";
    expect(linkedinFromSignature({ text: withQuote, reply: true })).toBe(
      "https://www.linkedin.com/in/mia-made-up",
    );
    // other languages
    const german =
      "Danke.\nMia https://www.linkedin.com/in/mia-made-up\n\nAm 01.12.2026 um 10:00 schrieb Other <o@example.invalid>:\n> hi\n> https://www.linkedin.com/in/other-person\n";
    expect(linkedinFromSignature({ text: german, reply: true })).toBe(
      "https://www.linkedin.com/in/mia-made-up",
    );
  });

  it("signature: forwarded in html without a wrapper the program knows", () => {
    const other = "https://www.linkedin.com/in/other-person";
    // the forwarded part is only text and loose lines after a marker
    const loose = `<div>FYI</div><div>---------- Forwarded message ---------</div><div>From: Other</div><div>Best, <a href="${other}">in</a></div>`;
    expect(linkedinFromSignature({ html: loose })).toBeNull();
    // a signature that sits inside the forwarded part is not theirs
    const inside = `<div>FYI</div><div>Begin forwarded message:</div><div class="gmail_signature"><a href="${other}">in</a></div>`;
    expect(linkedinFromSignature({ html: inside })).toBeNull();
    // theirs above the marker still counts
    const own = `<div>FYI</div><div class="gmail_signature"><a href="${mia}">in</a></div><div>---------- Forwarded message ---------</div><div><a href="${other}">in</a></div>`;
    expect(linkedinFromSignature({ html: own })).toBe(mia);
  });

  it("a look-alike host is no LinkedIn", () => {
    expect(
      linkedinFromSignature({ text: "Best\nfakelinkedin.com/in/bob\n" }),
    ).toBeNull();
    expect(
      linkedinFromSignature({
        text: "Best\nhttps://fakelinkedin.com/in/bob\n",
      }),
    ).toBeNull();
    expect(linkedinFromSignature({ text: "Best\nlinkedin.com/in/bob\n" })).toBe(
      "https://www.linkedin.com/in/bob",
    );
  });
});
