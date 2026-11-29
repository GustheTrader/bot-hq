import ts from 'typescript';

/**
 * Can a Macro `ExecuteCode` program run without the user's approval? Macro has one tool for everything, reading and
 * changing alike, so the program itself is checked: it runs unasked only when every step in it is on the list of
 * things known to read. Anything this cannot prove (an unknown method, computed names, imports, network globals,
 * a function that came from somewhere else) means "ask". New SDK methods are therefore asked about until added here.
 *
 * This is a guard against a bot changing or sending things by its own decision, not a sandbox against a program
 * written to deceive it, and not against a bot that reaches around the app on its own computer.
 */

const list = (s: string) => new Set(s.split(/\s+/).filter(Boolean));

/** Macro SDK methods that only read, taken from the SDK's own index (2026-11-28). */
const SDK_READS = list(`
  access accessLevel account active activeCall activeSince activity agent agentConversations agents all anchors answers
  attachment attachments author autoArchive autoArchivePreferences availabilityCalendars blockedDomains blockedSenders
  booking bookings bots bulkEntityProperties byId bySource byTeamSlug bytes calculate calendar calendarInvitations
  calendars canvas casts changes changesPatch channel channels chats children coding codingPreferences color column
  columnCasts columnConversion columns comments community companyByDomain companyById completed config
  connectionProviders contactByEmail contactById contacts content contentWithRevision context createdAt current
  dataType defaultSandboxSize definition delivery description detail direct directory discover discussion document
  domain domains downloadEml drafts email entriesFor event excludedThreads exportCsv exportTimeCsv filters find
  findSimilar foldedLog followup forEntity forPullRequest from fromListing fromLive fromName fromPreview
  githubPullRequestFacets githubPullRequests history ics importedBy inList inbox insights inspect invites isAgent
  isMultiSelect item items label labels layout links list listRegisteredWork listWithFields listedField lookup me
  members message messageAttachments messageThreadById messages messagesAfter metadata mine myAccessRequest myPrincipalId
  myResponse name named notificationSettings occurrences operationStatus operations options origin page parse
  participants patch peek pendingApprovals permission permissions position positions preferences previewSmartTag
  profilePicture profilePictures properties propertyReference providerUrl pullRequests queryRows questions queue
  readDesign readIllustrator readPhotoshop readPresentation readReceipts readWord recent recentlyDeleted reference
  registeredWork reminders render replies repositories repositoryBranches rescheduleSlots residents responseSummary
  result review ringState root row rowById rowHistory rows scene scheduled schema scope search searchCompanies
  searchContacts searchEntries searchTools sections seen sends session sessions settings settingsOperations shortId
  skillDescription skills slug source spreadsheet sql stageRequirements state status subject summaries summary
  systemSkills table tags tally teamAvailability teamOutOfOffice teamPage teamShare teamSharing teammates template
  thread threadId timeEntries timeLogged timeSummary timelinePage timer title toBlock toDocument toJSON toMarkdown
  toMention toolApprovalById tools trashed turns updatedAt updates usage user version viewPositions views webUrl
  withView writable get id url kind text owner project fileType deletedAt entityType
  abandonedAt added allowPermissionBypass appearance apps archived archivedAt archivedBy attendance attendees audience
  autoAcceptPermissions avatarUrl backfill bcc body branchedFrom callerAccess calls canAdd canManage canSend
  cannotAddReason cc cells channelName channelScope closesAt company companyDomain companyDomainEmails connected
  contentId contributesToAvailability createdBy createdByRun creator dataUrl database date defaultLinkShare
  defaultModel deleted deliveryState descriptionMarkdown disappearingSeconds done draft draftGeneration durationMs
  editedAt emailAddress emailDomain emailLink emailSync emails enabled endedAt endpointUrl endsAt error errorCode
  expiresAt filename firstInteraction foreignEntityId forwarded guestPolicy guests harness hasAgent hidden
  historicParticipants host hosts identity inboxVisible instructions invitedBy isActive isCoding isImportant isPrimary
  isRead isReadOnly isSubscription isSyncActive isValid isWritable key labelListVisibility lastActivityAt
  lastInteraction lastSentAt lastUsedAt latestInboundAt latestNonSpamAt latestOutboundAt limits link linkId location
  mentions messageListVisibility mimeType minutes model modifiedAt namespace needsReauth nextRunAt note parent
  phoneNumber photoUrl pinned prefix provider providerId questionLabels reactions recordType recordingPreviewUrl
  recordingStartedAt recordingUrl recurrenceLines replyTo repoUrl requestedLevel requester rescheduleCount
  rescheduledAt resolved resolvedAt resolvedBy revision revokedAt rich role roomName runVisibility sandboxSize
  scheduledEnd scheduledStart sendReason sender sendingIdentity sent sentAt sfsId sharePermissions shareWithTeam
  shared sharing size sourceTemplate startedAt startsAt storedForAuthEntity storedForId syncError syncStatus tables
  task tasks team teamShareAccessLevel time timeZone to transcript transparency trashedAt trigger type unreadCount
  viewOnce viewedAt viewerCan workspace workspaceId
`);

/** Ordinary JavaScript methods a program uses on its own data. Names an SDK method also has are checked below. */
const JS_METHODS = list(`
  map filter reduce reduceRight forEach find findIndex findLast findLastIndex some every flatMap flat sort toSorted slice
  concat includes indexOf lastIndexOf push pop shift unshift splice reverse toReversed keys values entries has split trim
  trimStart trimEnd toLowerCase toUpperCase startsWith endsWith replaceAll match matchAll test exec padStart padEnd
  localeCompare toString toFixed toISOString toLocaleDateString toLocaleString toLocaleTimeString getTime getFullYear
  getMonth getDate getDay getHours getMinutes getUTCFullYear getUTCMonth getUTCDate setDate setHours setMonth now
  stringify isArray fromEntries assign max min round floor ceil abs trunc sign allSettled race reject then catch finally
  at substring charAt codePointAt normalize repeat search valueOf next isInteger isFinite isNaN parseInt parseFloat
`);

/** Names both a harmless built-in and something in the SDK that changes data: only the built-in's own shape passes. */
const SHARED_NAMES: Record<string, (ctx: { receiver: ts.Expression; args: readonly ts.Expression[]; collections: Set<string> }) => boolean> = {
  set: (c) => isCollection(c), add: (c) => isCollection(c), delete: (c) => isCollection(c), clear: (c) => isCollection(c),
  join: (c) => c.args.length === 1 && ts.isStringLiteralLike(c.args[0]),
  replace: (c) => c.args.length === 2 && (ts.isStringLiteralLike(c.args[0]) || c.args[0].kind === ts.SyntaxKind.RegularExpressionLiteral),
  resolve: (c) => ts.isIdentifier(c.receiver) && c.receiver.text === 'Promise',
  log: (c) => isConsole(c.receiver), warn: (c) => isConsole(c.receiver), error: (c) => isConsole(c.receiver),
};
const isCollection = (c: { receiver: ts.Expression; collections: Set<string> }) => ts.isIdentifier(c.receiver) && c.collections.has(c.receiver.text);
const isConsole = (e: ts.Expression) => ts.isIdentifier(e) && e.text === 'console';

/** Methods that run a function handed to them, and which arguments they run. */
const CALLBACK_ARGS = new Map<string, number[]>([
  ...[...list('map filter reduce reduceRight forEach find findIndex findLast findLastIndex some every flatMap sort toSorted catch finally')].map((n): [string, number[]] => [n, [0]]),
  ['then', [0, 1]], ['replace', [1]], ['replaceAll', [1]], ['from', [1]], ['stringify', [1]], ['parse', [1]],
]);
/** Property names JavaScript calls by itself, when it awaits, prints or converts an object. */
const HOOKS = list('then toString valueOf toJSON');

/** Only a function the program wrote, a plain converter or plain data: never a method picked off the SDK, which would run unchecked. */
function isOwnCallback(e: ts.Expression, functions: Set<string>): boolean {
  if (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e) || ts.isSatisfiesExpression(e)) return isOwnCallback(e.expression, functions);
  if (ts.isIdentifier(e)) return functions.has(e.text) || GLOBAL_CALLS.has(e.text) || e.text === 'undefined';
  return ts.isArrowFunction(e) || ts.isFunctionExpression(e) || ts.isObjectLiteralExpression(e) || ts.isArrayLiteralExpression(e)
    || ts.isLiteralExpression(e) || ts.isTemplateExpression(e)
    || e.kind === ts.SyntaxKind.NullKeyword || e.kind === ts.SyntaxKind.TrueKeyword || e.kind === ts.SyntaxKind.FalseKeyword;
}

/** The shape rule for a shared name. Only listed names: not `valueOf` and other names every object inherits. */
const sharedRule = (name: string) => (Object.hasOwn(SHARED_NAMES, name) ? SHARED_NAMES[name] : undefined);

/** Never without asking: ways out to the network, to the sign-in token, or around this check. */
const BANNED_NAMES = list(`
  eval Function fetch globalThis self window Deno Reflect Proxy WebSocket XMLHttpRequest Worker process require
  constructor __proto__ prototype call apply bind token hosts web unfurls requestedAs Macro importScripts
`);

const GLOBAL_CALLS = list('String Number Boolean Array Object BigInt parseInt parseFloat isNaN isFinite encodeURIComponent decodeURIComponent');
const CONSTRUCTORS = list('Map Set Date Error RegExp Array Promise URL URLSearchParams');
/** Built-in names the rules above trust, so a program may not give them a meaning of its own. */
const TRUSTED = new Set([...GLOBAL_CALLS, ...CONSTRUCTORS, ...list('console JSON Math Intl')]);

/** The second parameter of a callback to an array method that hands it the position, as in `items.map((x, i) => …)`. */
function isArrayPosition(p: ts.ParameterDeclaration): boolean {
  const fn = p.parent;
  const callNode = fn.parent;
  return (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) && fn.parameters[1] === p && !!callNode && ts.isCallExpression(callNode) && callNode.arguments[0] === fn
    && ts.isPropertyAccessExpression(callNode.expression) && ['map', 'filter', 'find', 'findIndex', 'flatMap', 'some', 'every'].includes(callNode.expression.name.text);
}

/** An index that can only be a number, so `list[index]` cannot reach a method by name. */
function isPosition(e: ts.Expression, numbers: Set<string>): boolean {
  if (ts.isNumericLiteral(e)) return true;
  if (ts.isIdentifier(e)) return numbers.has(e.text);
  if (!ts.isBinaryExpression(e)) return false;
  // `a - b` is a number whatever a and b are; `a + b` only when both already are.
  const op = e.operatorToken.kind;
  if (op === ts.SyntaxKind.MinusToken) return true;
  return (op === ts.SyntaxKind.PlusToken || op === ts.SyntaxKind.AsteriskToken) && isPosition(e.left, numbers) && isPosition(e.right, numbers);
}

/** Names declared in the program, split into local functions and local Maps/Sets. A name declared any other way too is neither. */
function declarations(file: ts.SourceFile) {
  type Kind = 'function' | 'collection' | 'number' | 'other';
  const kinds = new Map<string, Set<Kind>>();
  const note = (name: ts.BindingName, kind: Kind) => {
    if (ts.isIdentifier(name)) (kinds.get(name.text) ?? kinds.set(name.text, new Set()).get(name.text)!).add(kind);
    else for (const el of name.elements) if (ts.isBindingElement(el)) note(el.name, 'other');
  };
  const visit = (n: ts.Node) => {
    if (ts.isFunctionDeclaration(n) && n.name) note(n.name, 'function');
    else if (ts.isVariableDeclaration(n)) {
      const v = n.initializer;
      const isConst = !!(ts.getCombinedNodeFlags(n) & ts.NodeFlags.Const);
      if (isConst && v && (ts.isArrowFunction(v) || ts.isFunctionExpression(v))) note(n.name, 'function');
      else if (isConst && v && ts.isNewExpression(v) && ts.isIdentifier(v.expression) && (v.expression.text === 'Map' || v.expression.text === 'Set')) note(n.name, 'collection');
      else if (v && ts.isNumericLiteral(v) && ts.isVariableDeclarationList(n.parent) && ts.isForStatement(n.parent.parent)) note(n.name, 'number');
      else note(n.name, 'other');
    } else if (ts.isParameter(n)) note(n.name, isArrayPosition(n) ? 'number' : 'other');
    else if (ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment && ts.isIdentifier(n.left)
      && !(n.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken && ts.isNumericLiteral(n.right))) note(n.left, 'other');
    // `[f] = [x]` and `for (f of list)` give a name a new value too.
    const target = ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && (ts.isArrayLiteralExpression(n.left) || ts.isObjectLiteralExpression(n.left)) ? n.left
      : (ts.isForOfStatement(n) || ts.isForInStatement(n)) && !ts.isVariableDeclarationList(n.initializer) ? n.initializer : null;
    if (target) {
      const mark = (t: ts.Node) => { if (ts.isIdentifier(t)) note(t, 'other'); ts.forEachChild(t, mark); };
      mark(target);
    }
    ts.forEachChild(n, visit);
  };
  visit(file);
  const only = (kind: Kind) => new Set([...kinds].filter(([, k]) => k.size === 1 && k.has(kind)).map(([n]) => n));
  return { functions: only('function'), collections: only('collection'), numbers: only('number'), shadowed: [...kinds.keys()].find((n) => TRUSTED.has(n)) };
}

/** The longest program that is checked, and so the longest one shown on an approval card. */
export const MAX_PROGRAM = 40_000;

/** Null when the program only reads; otherwise, in words for the approval card, the first thing that needs a yes. */
export function macroProgramNeedsApproval(source: unknown): string | null {
  if (typeof source !== 'string' || !source.trim()) return 'there is no program to check';
  if (source.length > MAX_PROGRAM) return 'the program is too long to check';
  const file = ts.createSourceFile('program.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  if ((file as any).parseDiagnostics?.length) return 'the program could not be read';
  const { functions, collections, numbers, shadowed } = declarations(file);
  if (shadowed) return `it redefines "${shadowed}"`;
  let reason: string | null = null;
  const refuse = (why: string) => { reason ??= why; };

  const knownName = (name: string) => SDK_READS.has(name) || JS_METHODS.has(name) || sharedRule(name) !== undefined;

  const visit = (n: ts.Node) => {
    if (reason) return;
    // `thing.method<T>` counts as a type to the compiler, but it is a value that runs.
    if (ts.isExpressionWithTypeArguments(n)) return refuse('it uses code this check cannot follow');
    // Types are erased before the program runs.
    if (ts.isTypeNode(n) || ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n)) return;
    if (ts.isImportDeclaration(n)) { if (!n.importClause?.isTypeOnly) refuse('it imports another module'); return; }
    if (ts.isImportEqualsDeclaration(n) || (ts.isExportDeclaration(n) && n.moduleSpecifier)) return refuse('it imports another module');
    if (n.kind === ts.SyntaxKind.ImportKeyword) return refuse('it imports another module');
    if (ts.isTaggedTemplateExpression(n) || ts.isDecorator(n) || ts.isClassLike(n) || ts.isEnumDeclaration(n) || ts.isModuleDeclaration(n) || ts.isWithStatement(n)) {
      return refuse('it uses code this check cannot follow');
    }

    if ((ts.isIdentifier(n) || ts.isStringLiteralLike(n)) && BANNED_NAMES.has(n.text)) {
      const p = n.parent;
      const used = ts.isIdentifier(n)
        ? !(ts.isPropertyAssignment(p) && p.name === n)
        : (ts.isElementAccessExpression(p) && p.argumentExpression === n) || ts.isComputedPropertyName(p) || (ts.isBindingElement(p) && p.propertyName === n);
      if (used) return refuse(`it uses "${n.text}"`);
    }

    if (ts.isElementAccessExpression(n) && !isPosition(n.argumentExpression, numbers)) return refuse('it picks a property by a computed name');
    if (ts.isComputedPropertyName(n)) return refuse('it picks a property by a computed name');

    if (ts.isPropertyAccessExpression(n)) {
      const name = n.name.text;
      const p = n.parent;
      const called = ts.isCallExpression(p) && p.expression === n;
      if (called) {
        const shared = sharedRule(name);
        if (shared) { if (!shared({ receiver: n.expression, args: p.arguments, collections })) return refuse(`it calls ${name}()`); }
        else if (!knownName(name)) return refuse(`it calls ${name}()`);
        for (const i of CALLBACK_ARGS.get(name) ?? []) {
          const arg = p.arguments[i];
          if (arg && !isOwnCallback(arg, functions)) return refuse(`it hands ${name}() something to run that this check cannot follow`);
        }
        if (p.arguments.some(ts.isSpreadElement) && CALLBACK_ARGS.has(name)) return refuse(`it hands ${name}() something to run that this check cannot follow`);
      } else if (!knownName(name) && SDK_CHANGES.test(name)) return refuse(`it refers to ${name}`);
      else if (sharedRule(name) && !isConsole(n.expression)) return refuse(`it refers to ${name}`);
      if (HOOKS.has(name) && ts.isBinaryExpression(p) && p.left === n && !isOwnCallback(p.right, functions)) return refuse(`it sets "${name}"`);
    }
    if (ts.isPropertyAssignment(n) && (ts.isIdentifier(n.name) || ts.isStringLiteralLike(n.name)) && HOOKS.has(n.name.text) && !isOwnCallback(n.initializer, functions)) return refuse(`it sets "${n.name.text}"`);
    if (ts.isShorthandPropertyAssignment(n) && HOOKS.has(n.name.text) && !functions.has(n.name.text)) return refuse(`it sets "${n.name.text}"`);
    if (ts.isNewExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'Promise' && n.arguments?.[0] && !isOwnCallback(n.arguments[0], functions)) return refuse('it hands Promise something to run that this check cannot follow');

    // `const { archive } = thread` hands a method out under a bare name.
    if (ts.isBindingElement(n) && ts.isObjectBindingPattern(n.parent)) {
      const key = n.propertyName ?? n.name;
      if (ts.isIdentifier(key) || ts.isStringLiteralLike(key)) {
        if (!knownName(key.text) && SDK_CHANGES.test(key.text)) return refuse(`it refers to ${key.text}`);
        if (sharedRule(key.text)) return refuse(`it refers to ${key.text}`);
      }
    }

    if (ts.isCallExpression(n)) {
      const f = n.expression;
      if (!ts.isPropertyAccessExpression(f) && !(ts.isIdentifier(f) && (functions.has(f.text) || GLOBAL_CALLS.has(f.text)))) {
        return refuse(ts.isIdentifier(f) ? `it calls ${f.text}(), which this check cannot follow` : 'it makes a call this check cannot follow');
      }
    }
    if (ts.isNewExpression(n)) {
      const f = n.expression;
      if (!(ts.isIdentifier(f) && CONSTRUCTORS.has(f.text))) return refuse('it creates an object this check cannot follow');
    }
    ts.forEachChild(n, visit);
  };
  visit(file);
  return reason;
}

/** Verbs the SDK's changing methods start with; used where a name is mentioned without being called. */
const SDK_CHANGES = /^(accept|activate|add|answer|apply|approve|archive|assign|attach|block|book|cancel|change|choose|claim|clear|comment|complete|confirm|connect|control|convert|copy|create|decide|decline|delete|disable|disconnect|discard|dismiss|dm|edit|enable|end|favorite|follow|forward|generate|grant|hide|import|infer|insert|invite|join|keep|know|leave|link|listen|log|mark|merge|mint|move|mute|on|open|pause|pin|post|prepare|preview|private|publish|query|react|read$|reassign|recover|record|register|reject|remove|rename|reopen|reorder|replace|reply|report|request|reschedule|reset|resolve|restore|resume|retire|retry|revoke|rewrite|rotate|rsvp|run|save|schedule|send|set|share|simple|snooze|start|steer|stop|structured|submit|subscribe|suggest|sync|toggle|token|transfer|trash|trigger|typing|un|update|upload|upsert|use|validate|verify|vote|withdraw|write)([A-Z_]|$)/;
