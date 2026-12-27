// Made-up data for the demo host. Nothing here is real: names, addresses and
// text are invented, and every address uses the reserved example.test domain.

const basePermissions = {
  read: true,
  write: true,
  send: true,
  settingsUrl: "https://raven.example.test/settings",
};
const appUrl = "https://raven.example.test";
const accounts = [
  {
    id: "acct-work",
    email: "casey@work.example.test",
    name: "Casey",
    provider: "google",
  },
  {
    id: "acct-home",
    email: "casey@home.example.test",
    name: "Casey",
    provider: "microsoft",
  },
];

const day = 86_400_000;
const ago = (ms) => new Date(Date.now() - ms).toISOString();
const ahead = (ms) => new Date(Date.now() + ms).toISOString();

const threads = [
  {
    id: "t1",
    acct: "acct-work",
    from: '"Alex Rivera" <alex@partner.example.test>',
    subject: "Harbor lease: draft terms",
    snippet:
      "I put the terms in a short list. Could you look at section 3 before Friday?",
    date: ago(0.1 * day),
    unread: true,
    count: 2,
  },
  {
    id: "t2",
    acct: "acct-home",
    from: '"Morgan Lee" <morgan@club.example.test>',
    subject: "Saturday sailing plans",
    snippet:
      "We meet at 9 at the dock. Bring a warm jacket and your own lunch.",
    date: ago(0.4 * day),
    unread: true,
    count: 1,
  },
  {
    id: "t3",
    acct: "acct-work",
    from: '"Sam Okafor" <sam@supplier.example.test>',
    subject: "Invoice 2041 and delivery date",
    snippet:
      "The delivery moves to Tuesday. The invoice is attached for your records.",
    date: ago(1.2 * day),
    unread: false,
    count: 3,
  },
  {
    id: "t4",
    acct: "acct-work",
    from: '"Jordan Smith" <jordan@studio.example.test>',
    subject: "Photos from the site visit",
    snippet:
      "Here are the pictures. The second one shows the crack in the wall.",
    date: ago(2.5 * day),
    unread: false,
    count: 1,
  },
  {
    id: "t5",
    acct: "acct-home",
    from: '"Pat Quinn" <pat@family.example.test>',
    subject: "Birthday dinner",
    snippet: "Table for six at seven. Let me know about the cake.",
    date: ago(3 * day),
    unread: false,
    count: 1,
  },
  {
    id: "t6",
    acct: "acct-work",
    from: '"Riley Chen" <riley@vendor.example.test>',
    subject: "Quarterly numbers",
    snippet: "The short version: up four percent, costs flat.",
    date: ago(4 * day),
    unread: false,
    count: 2,
  },
];

const bodyHtml = `<div style="font-family: Georgia; color: #222; width: 9000px"><p>Hello Casey,</p><p>Here are the <b>terms</b> in a short list:</p><ul><li>Term: two years</li><li>Notice: three months</li><li>Section 3: access to the dock</li></ul><p><a href="https://partner.example.test/terms">Open the full terms</a></p><img src="https://tracker.example.test/pixel.gif" width="1" height="1"><script>window.__pwned = true</script><p onclick="window.__pwned = true">Thanks, Alex</p></div>`;

const messagesOf = (id, permissions) => {
  const t = threads.find((item) => item.id === id) ?? threads[0];
  const own = accounts.find((a) => a.id === t.acct);
  const first = {
    id: `${id}-m1`,
    threadId: id,
    subject: t.subject,
    from: t.from,
    to: own.email,
    cc: "",
    replyTo: "",
    date: t.date,
    snippet: t.snippet,
    body: `${t.snippet}\n\nBest,\n${t.from.split('"')[1] ?? ""}`,
    html: id === "t1" ? bodyHtml : null,
    unread: t.unread,
    draftId: null,
    attachments:
      id === "t3"
        ? [
            {
              attachmentId: "att1",
              filename: "invoice-2041.pdf",
              mimeType: "application/pdf",
              size: 48_213,
              inline: false,
            },
          ]
        : [],
  };
  return { emailAccount: own, threadId: id, messages: [first], permissions };
};

const drive = {
  own: [
    {
      id: "f-notes",
      name: "Meeting notes.txt",
      kind: "file",
      size: 412,
      mimeType: "text/plain",
    },
    {
      id: "f-photo",
      name: "Dock photo.png",
      kind: "file",
      size: 285,
      mimeType: "image/png",
    },
    {
      id: "f-plan",
      name: "Harbor plan.pdf",
      kind: "file",
      size: 1024,
      mimeType: "application/pdf",
    },
    {
      id: "f-big",
      name: "Site video.mp4",
      kind: "file",
      size: 52_000_000,
      mimeType: "video/mp4",
    },
    {
      id: "d-docs",
      name: "Documents",
      kind: "folder",
      size: null,
      mimeType: null,
    },
  ],
};
// A 1x1 green PNG.
const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPj/HwADBwIAMCbHYQAAAABJRU5ErkJggg==";
const TEXT =
  "Harbor meeting notes\n\n- Lease terms agreed in principle\n- Dock access to be confirmed\n- Next call on Thursday\n";
const toB64 = (text) => btoa(text);

const chats = [
  {
    id: "c1",
    acct: "acct-work",
    name: "#harbor",
    provider: "SLACK",
    unread: true,
    done: false,
    answerUrl: "https://app.slack.com/client/T1/C1",
    messages: [
      {
        id: "c1-m1",
        sender: "Dana",
        at: ago(0.3 * day),
        parts: [
          { type: "text", text: "The surveyor confirmed " },
          { type: "bold", text: "Thursday at ten" },
          { type: "text", text: "." },
        ],
        isOwn: false,
      },
      {
        id: "c1-m2",
        sender: "Casey",
        at: ago(0.2 * day),
        parts: [
          { type: "text", text: "Thanks — see the " },
          {
            type: "link",
            text: "plan",
            href: "https://partner.example.test/plan",
          },
          { type: "text", text: "." },
        ],
        isOwn: true,
      },
    ],
  },
  {
    id: "c2",
    acct: "acct-work",
    name: "Taylor",
    provider: "TEAMS",
    unread: false,
    done: false,
    answerUrl: null,
    messages: [
      {
        id: "c2-m1",
        sender: "Taylor",
        at: ago(1 * day),
        parts: [{ type: "text", text: "Can you send me the plan again?" }],
        isOwn: false,
      },
    ],
  },
  {
    id: "c3",
    acct: "acct-home",
    name: "Sailing crew",
    provider: "SLACK",
    unread: false,
    done: true,
    answerUrl: "https://app.slack.com/client/T2/C3",
    messages: [
      {
        id: "c3-m1",
        sender: "Morgan",
        at: ago(2 * day),
        parts: [{ type: "text", text: "Saturday is settled." }],
        isOwn: false,
      },
    ],
  },
];

const chatDetail = (chat) =>
  (chat.messages.at(-1)?.parts ?? []).map((part) => part.text).join("");

/** A short hash of the content a confirmation is bound to. */
function hashOf(parts) {
  let h1 = 0xde_ad_be_ef;
  let h2 = 0x41_c6_ce_57;
  for (const char of JSON.stringify(parts)) {
    const code = char.codePointAt(0);
    h1 = Math.imul(h1 ^ code, 2_654_435_761);
    h2 = Math.imul(h2 ^ code, 1_597_334_677);
  }
  return `${h1 >>> 0}-${h2 >>> 0}`;
}

export function createMock({ dropConfirmedSends = 0, canSend = true } = {}) {
  const permissions = { ...basePermissions, send: canSend };
  const state = {
    calls: [],
    sends: 0,
    sentMutations: new Set(),
    // As the server keeps them: a confirmation is bound to the content it
    // previewed, is used once, and leaves a marker for the content it sent.
    confirmations: new Map(),
    usedConfirmations: new Map(),
    sentMarkers: new Map(),
    dropConfirmedSends,
    removed: new Set(),
    names: {},
    changes: [],
    drafts: [],
    chat: Object.fromEntries(
      chats.map((chat) => [chat.id, { unread: chat.unread, done: chat.done }]),
    ),
  };

  const file = (item) => ({
    ...item,
    name: state.names[item.id] ?? item.name,
    source: "raven",
    sourceLabel: "Raven Drive",
    updatedAt: ago(2 * day),
    emailAccountId: "acct-work",
    spaceId: null,
    link: null,
    editUrl: /\.(txt|docx)$/.test(item.name)
      ? `${appUrl}/acct-work/storage/raven-drive`
      : null,
    canShare: item.kind === "file",
  });

  const handlers = {
    viewer_inbox: (args) => {
      const query = (args.query ?? "").toLowerCase();
      let list = threads.filter(
        (t) =>
          !state.removed.has(t.id) &&
          (!query || `${t.subject} ${t.snippet}`.toLowerCase().includes(query)),
      );
      if (args.limit) list = list.slice(0, args.limit);
      return {
        permissions,
        appUrl,
        accounts,
        threads: list.map((t) => ({
          id: t.id,
          emailAccountId: t.acct,
          mailbox: accounts.find((a) => a.id === t.acct).email,
          subject: t.subject,
          from: t.from,
          snippet: t.snippet,
          date: t.date,
          unread: state.changes.includes(`unread:${t.id}`)
            ? true
            : state.changes.includes(`read:${t.id}`)
              ? false
              : t.unread,
          messageCount: t.count,
        })),
        pageTokens: {},
        failedAccounts: [],
      };
    },
    read_mail: (args) => messagesOf(args.threadId, permissions),
    change_mail: (args) => {
      state.changes.push(`${args.action}:${args.threadId}`);
      if (args.action === "archive") state.removed.add(args.threadId);
      if (args.action === "unarchive") state.removed.delete(args.threadId);
      return { threadId: args.threadId, action: args.action, applied: true };
    },
    save_mail_draft: (args) => {
      const draftId = args.draftId ?? `draft-${state.drafts.length + 1}`;
      state.drafts.push({ ...args, draftId });
      return { draftId, sent: false };
    },
    send_mail: (args) => {
      const binding = hashOf([
        args.to,
        args.cc,
        args.subject,
        args.body,
        args.replyToMessageId,
        args.draftId,
      ]);
      const stored = args.confirmationId
        ? state.confirmations.get(args.confirmationId)
        : undefined;
      if (stored && stored.binding === binding) {
        const earlier = state.usedConfirmations.get(args.confirmationId);
        // A confirmation is used once; a repeat gets the send's state and starts nothing.
        if (earlier)
          return {
            sent: true,
            repeat: true,
            status: "held",
            confirmationId: args.confirmationId,
          };
        state.usedConfirmations.set(args.confirmationId, {
          mutationId: args.mutationId,
        });
        state.sentMarkers.set(binding, {
          mutationId: args.mutationId,
          usedAt: new Date().toISOString(),
        });
        // One send for each mutationId, however many confirmations carry it.
        if (!state.sentMutations.has(args.mutationId)) {
          state.sentMutations.add(args.mutationId);
          state.sends += 1;
        }
        if (state.dropConfirmedSends > 0) {
          state.dropConfirmedSends -= 1;
          return "__lost__"; // the mail went out; only the answer is lost
        }
        return {
          sent: true,
          repeat: false,
          status: "held",
          confirmationId: args.confirmationId,
        };
      }
      const confirmationId = `conf-${state.confirmations.size + 1}`;
      state.confirmations.set(confirmationId, { binding });
      const marker = state.sentMarkers.get(binding);
      return {
        sent: false,
        confirmationId,
        preview: { to: args.to, subject: args.subject },
        ...(marker && {
          alreadySentAt: marker.usedAt,
          message: `This exact email was already sent at ${marker.usedAt}.`,
        }),
        ...(args.confirmationId &&
          !marker && {
            message:
              "Nothing was sent: the confirmation expired or the email changed.",
          }),
      };
    },
    viewer_today: (args) => {
      const limit = args.limit ?? 5;
      const row = (kind, key, title, subject, preview, at, extra = {}) => ({
        key,
        kind,
        title,
        subject,
        preview,
        at,
        lateDays: null,
        emailAccountId: "acct-work",
        threadId: null,
        link: null,
        ...extra,
      });
      return {
        permissions,
        appUrl,
        failedAccounts: [],
        answerMore: false,
        answer: [
          row(
            "answer",
            "answer:1",
            "Alex Rivera",
            "Harbor lease: draft terms",
            "Could you look at section 3 before Friday?",
            ago(0.1 * day),
            { threadId: "t1" },
          ),
          row(
            "answer",
            "answer:2",
            "Sam Okafor",
            "Invoice 2041 and delivery date",
            "The delivery moves to Tuesday.",
            ago(1.2 * day),
            { threadId: "t3" },
          ),
        ].slice(0, limit),
        meetings: [
          row(
            "meeting",
            "meeting:1",
            "Dock walk with the surveyor",
            "",
            "",
            ahead(0.1 * day),
            { link: "https://meet.example.test/dock-walk" },
          ),
          row(
            "meeting",
            "meeting:2",
            "Weekly planning",
            "",
            "",
            ahead(1.1 * day),
          ),
        ].slice(0, limit),
        waiting: [
          row(
            "waiting",
            "waiting:1",
            "Riley Chen",
            "Quarterly numbers",
            "Please confirm the total.",
            ago(5 * day),
            { threadId: "t6", lateDays: 5 },
          ),
        ].slice(0, limit),
      };
    },
    viewer_files: (args) => {
      if (args.itemId) {
        const item = drive.own.find((f) => f.id === args.itemId);
        return {
          permissions,
          appUrl,
          entries: item ? [file(item)] : [],
          nextMarker: null,
          spaceId: null,
          folderId: null,
          message: null,
        };
      }
      if (args.query)
        return {
          permissions,
          appUrl,
          entries: drive.own
            .filter((f) =>
              f.name.toLowerCase().includes(args.query.toLowerCase()),
            )
            .map(file),
          nextMarker: null,
          spaceId: null,
          folderId: null,
          message: null,
        };
      if (args.spaceId || args.folderId)
        return {
          permissions,
          appUrl,
          entries: [
            file({
              id: "f-inner",
              name: "Inside.txt",
              kind: "file",
              size: 20,
              mimeType: "text/plain",
            }),
          ],
          nextMarker: null,
          spaceId: args.spaceId ?? null,
          folderId: args.folderId ?? null,
          message: null,
        };
      const entries = drive.own
        .filter((f) => !state.removed.has(`file:${f.id}`))
        .map(file);
      entries.push({
        id: "space-1",
        name: "Harbor team space",
        kind: "space",
        source: "team",
        sourceLabel: "Harbor team space",
        size: null,
        updatedAt: null,
        mimeType: null,
        emailAccountId: "acct-work",
        spaceId: "space-1",
        link: null,
        editUrl: null,
        canShare: false,
      });
      entries.push({
        id: "linked:1",
        name: "Budget 2027.xlsx",
        kind: "file",
        source: "linked",
        sourceLabel: "Google Drive",
        size: 64_000,
        updatedAt: ago(5 * day),
        mimeType: null,
        emailAccountId: "acct-work",
        spaceId: null,
        link: "https://drive.example.test/budget",
        editUrl: null,
        canShare: false,
      });
      return {
        permissions,
        appUrl,
        entries: args.limit ? entries.slice(0, args.limit) : entries,
        nextMarker: null,
        spaceId: null,
        folderId: null,
        message: null,
      };
    },
    viewer_file_chunk: (args) => {
      const item = drive.own.find((f) => f.id === args.itemId);
      const data = item?.mimeType === "image/png" ? PNG : toB64(TEXT);
      const mime = item?.mimeType ?? "text/plain";
      return {
        name: item?.name ?? "file",
        mimeType: mime,
        size: 100,
        offset: 0,
        dataBase64: data,
        done: true,
      };
    },
    viewer_file_share: () => ({
      url: "https://share.example.test/s/abc123",
      expiresAt: ahead(14 * day),
    }),
    rename_drive_item: (args) => {
      state.names[args.itemId] = args.newName;
      return { item: { id: args.itemId, name: args.newName } };
    },
    delete_drive_item: (args) => {
      state.removed.add(`file:${args.itemId}`);
      return { item: { id: args.itemId, trashed: true } };
    },
    restore_drive_item: (args) => {
      state.removed.delete(`file:${args.itemId}`);
      return { item: { id: args.itemId } };
    },
    viewer_messages: (args) => {
      const query = (args.query ?? "").toLowerCase();
      let list = chats.filter(
        (chat) =>
          !state.chat[chat.id].done &&
          (!query ||
            `${chat.name} ${chatDetail(chat)}`.toLowerCase().includes(query)),
      );
      if (args.limit) list = list.slice(0, args.limit);
      return {
        permissions,
        appUrl,
        message: null,
        status: "ok",
        failedAccounts: [],
        cutByLimit: false,
        moreMatches: false,
        cut: false,
        rows: list.map((chat) => ({
          id: chat.id,
          title: chat.name,
          detail: chatDetail(chat),
          at: chat.messages.at(-1)?.at ?? null,
          link: `/mail/chats?conversationId=${chat.id}`,
          emailAccountId: chat.acct,
          unread: state.chat[chat.id].unread,
        })),
      };
    },
    viewer_conversation: (args) => {
      const chat = chats.find((item) => item.id === args.conversationId);
      const base = {
        permissions,
        appUrl,
        emailAccountId: args.emailAccountId ?? chat?.acct ?? "acct-work",
        conversationId: args.conversationId,
        name: "",
        provider: "",
        isDone: false,
        unread: false,
        syncError: null,
        answerUrl: null,
        messages: [],
        older: null,
        hasOlder: false,
        cut: false,
      };
      if (!chat) return { ...base, status: "notAvailable" };
      return {
        ...base,
        status: "ok",
        name: chat.name,
        provider: chat.provider,
        isDone: state.chat[chat.id].done,
        unread: state.chat[chat.id].unread,
        answerUrl: chat.answerUrl,
        messages: chat.messages,
      };
    },
    viewer_conversation_action: (args) => {
      const chat = chats.find((item) => item.id === args.conversationId);
      if (!chat)
        return {
          conversationId: args.conversationId,
          status: "notAvailable",
          unread: false,
          isDone: false,
        };
      const current = state.chat[chat.id];
      if (args.action === "read") current.unread = false;
      if (args.action === "unread") current.unread = true;
      if (args.action === "done") current.done = true;
      if (args.action === "restore") current.done = false;
      return {
        conversationId: chat.id,
        status: "ok",
        unread: current.unread,
        isDone: current.done,
      };
    },
    viewer_projects: () => ({
      permissions,
      appUrl,
      message: null,
      rows: [
        {
          id: "p1",
          title: "Harbor lease",
          detail: "12",
          at: null,
          link: "/projects/p1",
          emailAccountId: "acct-work",
        },
        {
          id: "p2",
          title: "Spring sailing season",
          detail: "5",
          at: null,
          link: "/projects/p2",
          emailAccountId: "acct-work",
        },
      ],
    }),
    search_everything: (args) => ({
      items: threads
        .filter((t) =>
          t.subject.toLowerCase().includes((args.text ?? "").toLowerCase()),
        )
        .map((t) => ({
          kind: "email",
          id: t.id,
          title: t.subject,
          snippet: t.snippet,
          date: t.date,
          threadId: t.id,
          account: t.acct,
          open: { kind: "email", emailAccountId: t.acct, threadId: t.id },
        })),
      sources: [],
    }),
  };

  return {
    state,
    permissions,
    appUrl,
    call(name, args) {
      state.calls.push({ name, args });
      const handler = handlers[name];
      if (!handler)
        return {
          isError: true,
          content: [{ type: "text", text: `Unknown tool ${name}` }],
        };
      const data = handler(args ?? {});
      if (data === "__lost__") return "__lost__";
      return {
        content: [{ type: "text", text: JSON.stringify(data).slice(0, 400) }],
        structuredContent: data,
      };
    },
    launch(place, extra = {}) {
      return {
        content: [{ type: "text", text: `${place} shown` }],
        structuredContent: {
          place,
          query: extra.query ?? null,
          itemId: extra.itemId ?? null,
          emailAccountId: extra.emailAccountId ?? null,
          permissions,
          appUrl,
        },
      };
    },
  };
}
