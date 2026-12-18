/**
 * Masar Telegram grade workflow.
 * Only the owner's private chat, the two fixed spreadsheets, and the fixed
 * C2:C11 grade ranges are used. The bot token stays in Script Properties.
 */
const MASAR = Object.freeze({
  OWNER_CHAT_ID: 'REPLACE_WITH_OWNER_CHAT_ID',
  BOT_TOKEN_PROPERTY: 'REPLACE_WITH_BOT_TOKEN_PROPERTY_NAME',
  SOURCE_SPREADSHEET_ID: 'REPLACE_WITH_SOURCE_SPREADSHEET_ID',
  TARGET_SPREADSHEET_ID: 'REPLACE_WITH_TARGET_SPREADSHEET_ID',
  SOURCE_SHEET: 'REPLACE_WITH_SOURCE_SHEET_NAME',
  TARGET_SHEET: 'REPLACE_WITH_TARGET_SHEET_NAME',
  FIRST_ROW: 2,
  ROW_COUNT: 10,
  UPDATES_LIMIT: 100,
  OFFSET_KEY: 'MASAR_UPDATE_OFFSET',
  COMMAND_MAX: 128,
  ORIGINAL_GRADES_KEY: 'MASAR_RESET_BASELINE_V1',
});

/** Poll Telegram; only the owner's private chat can run commands or callbacks. */
function pollMasar() {
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(15000);
    const token = requiredProperty_(MASAR.BOT_TOKEN_PROPERTY);
    const props = PropertiesService.getScriptProperties();
    const offsetText = props.getProperty(MASAR.OFFSET_KEY);
    const offset = offsetText === null ? undefined : parseOffset_(offsetText);
    let nextAllowedUpdate = offset === undefined ? -Infinity : offset;
    const updates = telegramGetUpdates_(token, offset);
    for (let i = 0; i < updates.length; i++) {
      const update = updates[i];
      if (!update || !Number.isSafeInteger(update.update_id)) continue;
      // Consume each update before side effects so stale/duplicate events cannot replay.
      if (update.update_id < nextAllowedUpdate) continue;
      nextAllowedUpdate = update.update_id + 1;
      props.setProperty(MASAR.OFFSET_KEY, String(nextAllowedUpdate));
      if (update.callback_query) {
        try { handleOwnerCallbackLocked_(token, update.callback_query); }
        catch (err) { /* Avoid logging request URLs or private update contents. */ }
        continue;
      }
      const message = update.message;
      if (message && message.chat && message.from &&
          message.chat.type === 'private' &&
          String(message.chat.id) === MASAR.OWNER_CHAT_ID &&
          String(message.from.id) === MASAR.OWNER_CHAT_ID) {
        try { handleOwnerMessageLocked_(token, message); }
        catch (err) {
          sendSafe_(token, MASAR.OWNER_CHAT_ID, 'تعذر إكمال الطلب. أعد المحاولة بعد التحقق من حالة الجدول.');
        }
      }
    }
  } catch (err) {
    // Do not log exceptions: they may contain Telegram's token-bearing request URL.
    console.error('Masar polling error. Check project configuration and service status.');
  } finally {
    try { lock.releaseLock(); } catch (_) {}
  }
}

/** Existing Apps Script trigger remains the one-minute polling mechanism. */
function installMasarTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (trigger) {
    if (trigger.getHandlerFunction() === 'pollMasar') ScriptApp.deleteTrigger(trigger);
  });
  ScriptApp.newTrigger('pollMasar').timeBased().everyMinutes(1).create();
}

function handleOwnerMessageLocked_(token, message) {
  const text = typeof message.text === 'string' ? message.text : '';
  if (text.length > MASAR.COMMAND_MAX || /[\u0000-\u001f\u007f]/.test(text)) {
    telegramSend_(token, MASAR.OWNER_CHAT_ID, 'الأمر غير صالح. استخدم /start أو /reset.');
    return;
  }
  const trimmed = text.trim();
  const command = (trimmed.split(/\s+/)[0] || '').split('@')[0].toLowerCase();
  if (command === '/start' || trimmed === 'بدء') {
    startFlow_(token);
  } else if (command === '/reset' || trimmed === 'إعادة البدء') {
    resetFlow_(token);
  } else {
    telegramSend_(token, MASAR.OWNER_CHAT_ID,
      'مرحبًا بك في مسار. أرسل /start لبدء نقل الدرجات، أو /reset لإرجاع الحالة السابقة.');
  }
}

/** Callback buttons are separately labeled and mapped to fixed actions. */
function handleOwnerCallbackLocked_(token, query) {
  const message = query && query.message;
  const from = query && query.from;
  const isOwnerPrivate = query && query.id && from && message && message.chat &&
    message.chat.type === 'private' &&
    String(message.chat.id) === MASAR.OWNER_CHAT_ID &&
    String(from.id) === MASAR.OWNER_CHAT_ID;
  if (!isOwnerPrivate) {
    if (query && query.id) answerCallbackSafe_(token, query.id, 'غير مصرح بهذا الإجراء.');
    return;
  }
  // Clear Telegram's loading spinner before performing spreadsheet work.
  if (query.data === 'masar_reset') {
    answerCallbackSafe_(token, query.id);
    resetFlow_(token);
  } else if (query.data === 'masar_start') {
    answerCallbackSafe_(token, query.id);
    startFlow_(token);
  } else {
    answerCallbackSafe_(token, query.id, 'هذا الزر غير معروف. أرسل /start للبدء.');
  }
}

function startFlow_(token) {
  // Exact requested welcome, followed immediately by the transfer (no sleep/delay).
  try {
    telegramSend_(token, MASAR.OWNER_CHAT_ID, 'أرحب يا استاذ، عطِني شوي وبخلص المهمة.', { remove_keyboard: true });
  } catch (err) {
    return;
  }

  try {
    copyApprovedGrades_();
  } catch (err) {
    if (err && err.writeStarted) {
      sendSafe_(token, MASAR.OWNER_CHAT_ID,
        'تعذر تأكيد النقل. استخدم /reset لاستعادة الحالة السابقة قبل إعادة /start.');
    } else if (err && err.userMessage) {
      sendSafe_(token, MASAR.OWNER_CHAT_ID, err.userMessage);
    } else {
      sendSafe_(token, MASAR.OWNER_CHAT_ID,
        'لم يتم النقل: تعذرت قراءة البيانات أو مطابقة الصفوف. لم تبدأ الكتابة؛ تحقق من الجدولين ثم أعد /start.');
    }
    return;
  }

  const keyboard = { inline_keyboard: [[{ text: 'إعادة البدء', callback_data: 'masar_reset' }]] };
  telegramSendSafe_(token, MASAR.OWNER_CHAT_ID, 'أبشرك يا أستاذ، خلصت المهمة.', keyboard);
}

function resetFlow_(token) {
  // Remove the legacy reply keyboard that otherwise remains on the phone.
  if (!telegramSendSafe_(token, MASAR.OWNER_CHAT_ID, 'جاري إعادة البدء...', { remove_keyboard: true })) return;
  let result;
  try {
    result = restoreOriginalGrades_();
  } catch (err) {
    if (err && err.writeStarted) {
      sendSafe_(token, MASAR.OWNER_CHAT_ID,
        'تعذر تأكيد استعادة الحالة السابقة. افحص ورقة الوجهة ونطاق الدرجات المحدد قبل إعادة المحاولة.');
    } else if (err && err.userMessage) {
      sendSafe_(token, MASAR.OWNER_CHAT_ID, err.userMessage);
    } else {
      sendSafe_(token, MASAR.OWNER_CHAT_ID,
        'تعذر الوصول إلى الحالة المحفوظة؛ لم تبدأ الاستعادة ولم تتغير الخلايا.');
    }
    return;
  }
  if (result && result.noSnapshot) {
    telegramSendSafe_(token, MASAR.OWNER_CHAT_ID,
      'لا توجد حالة سابقة محفوظة لإرجاعها؛ لم تتغير الخلايا.', {
        inline_keyboard: [[{ text: 'بدء', callback_data: 'masar_start' }]],
      });
    return;
  }
  // Exact confirmation plus a distinct visible inline action for the next cycle.
  telegramSendSafe_(token, MASAR.OWNER_CHAT_ID, 'تم تصفير الدرجات. الخطوة التالية: أرسل /start لبدء نقل الدرجات من جديد.', {
    inline_keyboard: [[{ text: 'بدء', callback_data: 'masar_start' }]],
  });
}

function validSnapshotCell_(value) {
  return value === null || value === '' || typeof value === 'string' ||
    typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value));
}

/** Load a private, versioned snapshot; malformed state fails closed. */
function readOriginalGradesSnapshot_() {
  const props = PropertiesService.getScriptProperties();
  const raw = props.getProperty(MASAR.ORIGINAL_GRADES_KEY);
  if (raw === null) return null;
  let snapshot;
  try { snapshot = JSON.parse(raw); } catch (err) { throw new Error('saved restore state is invalid'); }
  const valid = snapshot && snapshot.version === 1 &&
    snapshot.spreadsheetId === MASAR.TARGET_SPREADSHEET_ID &&
    snapshot.sheetName === MASAR.TARGET_SHEET &&
    snapshot.firstRow === MASAR.FIRST_ROW && snapshot.rowCount === MASAR.ROW_COUNT &&
    Array.isArray(snapshot.identities) && snapshot.identities.length === MASAR.ROW_COUNT &&
    Array.isArray(snapshot.originalGrades) && snapshot.originalGrades.length === MASAR.ROW_COUNT &&
    Array.isArray(snapshot.appliedGrades) && snapshot.appliedGrades.length === MASAR.ROW_COUNT;
  if (!valid) throw new Error('saved restore state is invalid');
  for (let i = 0; i < MASAR.ROW_COUNT; i++) {
    if (!Array.isArray(snapshot.identities[i]) || snapshot.identities[i].length !== 2 ||
        !Array.isArray(snapshot.originalGrades[i]) || snapshot.originalGrades[i].length !== 1 ||
        !Array.isArray(snapshot.appliedGrades[i]) || snapshot.appliedGrades[i].length !== 1 ||
        snapshot.originalGrades[i][0] !== '' ||
        !validSnapshotCell_(snapshot.appliedGrades[i][0])) {
      throw new Error('saved restore state is invalid');
    }
  }
  assertUniqueIdentityIds_(snapshot.identities, 'saved restore state');
  return snapshot;
}

/**
 * Safely establish the documented blank baseline when /reset is the first
 * command. A snapshot is created only when the target already equals the
 * current approved source grades; an already-blank target needs no state.
 */
function createInitialResetSnapshot_() {
  const source = sourceSheet_();
  const target = targetSheet_();
  const sourceRows = source.getRange(MASAR.FIRST_ROW, 1, MASAR.ROW_COUNT, 3).getValues();
  const targetIds = target.getRange(MASAR.FIRST_ROW, 1, MASAR.ROW_COUNT, 2).getValues();
  assertUniqueIdentityIds_(sourceRows, 'source');
  assertUniqueIdentityIds_(targetIds, 'target');
  const grades = target.getRange(MASAR.FIRST_ROW, 3, MASAR.ROW_COUNT, 1);
  const formulas = grades.getFormulas();
  for (let i = 0; i < MASAR.ROW_COUNT; i++) {
    if (!formulas[i] || formulas[i][0] !== '') {
      const cell = 'C' + (MASAR.FIRST_ROW + i);
      const error = new Error('Destination grade cell contains a formula.');
      error.userMessage = 'تم رفض الاستعادة: الخلية Grades!' + cell + ' تحتوي صيغة؛ لم تُمس أي خلية.';
      throw error;
    }
  }
  const approvedGrades = [];
  const sourceIdentities = [];
  for (let i = 0; i < MASAR.ROW_COUNT; i++) {
    const sourceRow = sourceRows[i];
    const targetRow = targetIds[i];
    if (!sourceRow || !targetRow || !sameIdentity_(sourceRow, targetRow)) {
      const rowNumber = MASAR.FIRST_ROW + i;
      const error = new Error('Source and destination identities differ.');
      error.userMessage = 'تم رفض الاستعادة: رقم أو اسم الطالب في الصف ' + rowNumber + ' لا يطابق المصدر؛ لم تُمس أي خلية.';
      throw error;
    }
    const grade = sourceRow[2];
    if (typeof grade !== 'number' || !Number.isFinite(grade) || grade < 0 || grade > 10) {
      throw new Error('invalid source grade at index ' + i);
    }
    sourceIdentities.push(targetRow.slice(0, 2));
    approvedGrades.push([grade]);
  }
  const current = grades.getValues();
  if (allBlank_(current)) return null;
  if (!sameMatrix_(current, approvedGrades)) {
    const error = new Error('Destination grades are neither blank nor the current approved grades.');
    error.userMessage = 'تم رفض الاستعادة: درجات الوجهة ليست فارغة ولا تطابق الدرجات الحالية؛ لم تُمس أي خلية.';
    throw error;
  }
  const snapshot = {
    version: 1,
    spreadsheetId: MASAR.TARGET_SPREADSHEET_ID,
    sheetName: MASAR.TARGET_SHEET,
    firstRow: MASAR.FIRST_ROW,
    rowCount: MASAR.ROW_COUNT,
    identities: sourceIdentities,
    originalGrades: Array.from({ length: MASAR.ROW_COUNT }, function () { return ['']; }),
    appliedGrades: approvedGrades,
  };
  const encoded = JSON.stringify(snapshot);
  if (encoded.length > 8000) throw new Error('Destination restore state exceeds the safe storage limit.');
  const props = PropertiesService.getScriptProperties();
  props.setProperty(MASAR.ORIGINAL_GRADES_KEY, encoded);
  if (props.getProperty(MASAR.ORIGINAL_GRADES_KEY) !== encoded) {
    throw new Error('Could not verify the saved restore state.');
  }
  return readOriginalGradesSnapshot_();
}
/** Restore the documented historical blank baseline for Grades!C2:C11. */
function restoreOriginalGrades_() {
  let snapshot = readOriginalGradesSnapshot_();
  if (!snapshot) {
    snapshot = createInitialResetSnapshot_();
    if (!snapshot) return { noSnapshot: true };
  }
  const target = targetSheet_();
  const targetIds = target.getRange(MASAR.FIRST_ROW, 1, MASAR.ROW_COUNT, 2).getValues();
  assertUniqueIdentityIds_(targetIds, 'target');
  for (let i = 0; i < MASAR.ROW_COUNT; i++) {
    if (!targetIds[i] || !sameIdentity_(snapshot.identities[i], targetIds[i])) {
      const rowNumber = MASAR.FIRST_ROW + i;
      const error = new Error('Destination identity differs from the saved restore state.');
      error.userMessage = 'تم رفض الاستعادة: رقم أو اسم الطالب في Grades!A' + rowNumber + ':B' + rowNumber + ' تغيّر منذ بدء النقل؛ لم تُمس أي خلية.';
      throw error;
    }
  }
  const grades = target.getRange(MASAR.FIRST_ROW, 3, MASAR.ROW_COUNT, 1);
  const formulas = grades.getFormulas();
  for (let j = 0; j < MASAR.ROW_COUNT; j++) {
    if (!formulas[j] || formulas[j][0] !== '') {
      const cell = 'C' + (MASAR.FIRST_ROW + j);
      const error = new Error('Destination grade cell contains a formula.');
      error.userMessage = 'تم رفض الاستعادة: الخلية Grades!' + cell + ' تحتوي صيغة؛ لم تُمس أي خلية.';
      throw error;
    }
  }

  const current = grades.getValues();
  const alreadyRestored = sameMatrix_(current, snapshot.originalGrades);
  const safeToRestore = current.length === MASAR.ROW_COUNT && current.every(function (row, index) {
    return Array.isArray(row) && row.length === 1 &&
      (row[0] === snapshot.originalGrades[index][0] || row[0] === snapshot.appliedGrades[index][0]);
  });
  if (!safeToRestore) {
    const error = new Error('Destination grades changed since the saved start.');
    error.userMessage = 'تم رفض الاستعادة: تغيّرت درجات الوجهة منذ /start؛ لم أستبدل التغييرات الحالية.';
    throw error;
  }
  if (!alreadyRestored) {
    try {
      grades.setValues(snapshot.originalGrades);
      SpreadsheetApp.flush();
      if (!sameMatrix_(grades.getValues(), snapshot.originalGrades)) throw new Error('restore verification failed');
    } catch (err) {
      err.writeStarted = true;
      throw err;
    }
  }
  const props = PropertiesService.getScriptProperties();
  props.deleteProperty(MASAR.ORIGINAL_GRADES_KEY);
  if (props.getProperty(MASAR.ORIGINAL_GRADES_KEY) !== null) {
    const error = new Error('saved restore state cleanup failed');
    error.writeStarted = !alreadyRestored;
    throw error;
  }
  return { restored: true, alreadyRestored: alreadyRestored };
}

/** Save the historical blank reset baseline privately, then write approved grades. */
function copyApprovedGrades_() {
  const source = sourceSheet_();
  const target = targetSheet_();
  const sourceRows = source.getRange(MASAR.FIRST_ROW, 1, MASAR.ROW_COUNT, 3).getValues();
  const targetRows = target.getRange(MASAR.FIRST_ROW, 1, MASAR.ROW_COUNT, 3).getValues();
  assertUniqueIdentityIds_(sourceRows, 'source');
  assertUniqueIdentityIds_(targetRows, 'target');
  const destinationGrades = target.getRange(MASAR.FIRST_ROW, 3, MASAR.ROW_COUNT, 1);
  const gradeFormulas = destinationGrades.getFormulas();
  for (let j = 0; j < MASAR.ROW_COUNT; j++) {
    if (!gradeFormulas[j] || gradeFormulas[j][0] !== '') {
      const cell = 'C' + (MASAR.FIRST_ROW + j);
      const error = new Error('Destination grade cell contains a formula.');
      error.userMessage = 'تم رفض /start: الخلية Grades!' + cell + ' تحتوي صيغة؛ لم تبدأ الكتابة.';
      throw error;
    }
  }
  const grades = [];
  for (let i = 0; i < MASAR.ROW_COUNT; i++) {
    const sourceRow = sourceRows[i];
    const targetRow = targetRows[i];
    if (!sourceRow || !targetRow || !sameIdentity_(sourceRow, targetRow)) {
      throw new Error('row identity mismatch at index ' + i);
    }
    const grade = sourceRow[2];
    if (typeof grade !== 'number' || !Number.isFinite(grade) || grade < 0 || grade > 10) {
      throw new Error('invalid source grade at index ' + i);
    }
    grades.push([grade]);
  }

  const props = PropertiesService.getScriptProperties();
  let snapshot = readOriginalGradesSnapshot_();
  const targetIds = targetRows.map(function (row) { return row.slice(0, 2); });
  if (snapshot) {
    for (let i = 0; i < MASAR.ROW_COUNT; i++) {
      if (!sameIdentity_(snapshot.identities[i], targetIds[i])) {
        const error = new Error('Saved restore state belongs to different destination rows.');
        error.userMessage = 'تم رفض /start: الصفوف تغيّرت منذ آخر دورة ولم أستبدل الحالة المحفوظة.';
        throw error;
      }
    }
    const current = destinationGrades.getValues();
    if (sameMatrix_(current, snapshot.appliedGrades) && sameMatrix_(grades, snapshot.appliedGrades)) {
      return { count: grades.length, alreadyApplied: true };
    }
    const safeToRetry = current.length === MASAR.ROW_COUNT && current.every(function (row, index) {
      return Array.isArray(row) && row.length === 1 &&
        (row[0] === snapshot.originalGrades[index][0] || row[0] === snapshot.appliedGrades[index][0]);
    });
    if (!safeToRetry) {
      const error = new Error('Destination grades changed while a restore snapshot is active.');
      error.userMessage = 'تم رفض /start: توجد تغييرات غير مستعادة في الوجهة؛ استخدم /reset أولًا.';
      throw error;
    }
    if (!sameMatrix_(grades, snapshot.appliedGrades)) {
      const error = new Error('Source grades changed while a restore snapshot is active.');
      error.userMessage = 'تم رفض /start: تغيّر المصدر أثناء وجود حالة محفوظة؛ استخدم /reset أولًا.';
      throw error;
    }
  } else {
    const currentGrades = destinationGrades.getValues();
    if (!allBlank_(currentGrades) && !sameMatrix_(currentGrades, grades)) {
      const error = new Error('Destination grades are neither blank nor the current approved grades.');
      error.userMessage = 'تم رفض /start: درجات الوجهة ليست فارغة ولا تطابق الدرجات الحالية؛ لم تبدأ الكتابة.';
      throw error;
    }
    // The owner confirmed the documented pre-transfer baseline was blank.
    const originalGrades = Array.from({ length: MASAR.ROW_COUNT }, function () { return ['']; });
    snapshot = {
      version: 1,
      spreadsheetId: MASAR.TARGET_SPREADSHEET_ID,
      sheetName: MASAR.TARGET_SHEET,
      firstRow: MASAR.FIRST_ROW,
      rowCount: MASAR.ROW_COUNT,
      identities: targetIds,
      originalGrades: originalGrades,
      appliedGrades: grades,
    };
    const encoded = JSON.stringify(snapshot);
    if (encoded.length > 8000) throw new Error('Destination restore state exceeds the safe storage limit.');
    props.setProperty(MASAR.ORIGINAL_GRADES_KEY, encoded);
    if (props.getProperty(MASAR.ORIGINAL_GRADES_KEY) !== encoded) {
      throw new Error('Could not verify the saved restore state.');
    }
  }

  let writeStarted = false;
  try {
    writeStarted = true;
    destinationGrades.setValues(grades);
    SpreadsheetApp.flush();
    if (!sameMatrix_(destinationGrades.getValues(), grades)) throw new Error('copy verification failed');
  } catch (err) {
    err.writeStarted = writeStarted;
    throw err;
  }
  return { count: grades.length };
}

function sourceSheet_() {
  const sheet = SpreadsheetApp.openById(MASAR.SOURCE_SPREADSHEET_ID).getSheetByName(MASAR.SOURCE_SHEET);
  if (!sheet) throw new Error('source sheet unavailable');
  return sheet;
}

function targetSheet_() {
  const sheet = SpreadsheetApp.openById(MASAR.TARGET_SPREADSHEET_ID).getSheetByName(MASAR.TARGET_SHEET);
  if (!sheet) throw new Error('target sheet unavailable');
  return sheet;
}

function assertUniqueIdentityIds_(rows, label) {
  if (!Array.isArray(rows) || rows.length !== MASAR.ROW_COUNT) {
    throw new Error(label + ' identities unavailable');
  }
  const seen = Object.create(null);
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const id = row && row.length >= 1 ? String(row[0] == null ? '' : row[0]).trim() : '';
    if (id === '' || seen[id]) throw new Error(label + ' contains a missing or duplicate ID');
    seen[id] = true;
  }
}
function sameIdentity_(sourceRow, targetRow) {
  return String(sourceRow[0]).trim() === String(targetRow[0]).trim() &&
    normaliseName_(sourceRow[1]) !== '' &&
    normaliseName_(sourceRow[1]) === normaliseName_(targetRow[1]);
}

function normaliseName_(value) {
  return String(value == null ? '' : value).normalize('NFKC').replace(/\s+/g, ' ').trim();
}

function sameMatrix_(a, b) {
  return Array.isArray(a) && a.length === b.length && a.every(function (row, i) {
    return row.length === b[i].length && row.every(function (value, j) { return value === b[i][j]; });
  });
}

function allBlank_(matrix) {
  return Array.isArray(matrix) && matrix.length === MASAR.ROW_COUNT && matrix.every(function (row) {
    return row.length === 1 && (row[0] === '' || row[0] === null);
  });
}

function telegramGetUpdates_(token, offset) {
  const payload = {
    method: 'getUpdates',
    timeout: 0,
    limit: MASAR.UPDATES_LIMIT,
    allowed_updates: ['message', 'callback_query'],
  };
  if (offset !== undefined) payload.offset = offset;
  const response = telegramApi_(token, payload);
  return Array.isArray(response.result) ? response.result : [];
}

function telegramSend_(token, chatId, text, replyMarkup) {
  const payload = { method: 'sendMessage', chat_id: chatId, text: text, disable_web_page_preview: true };
  if (replyMarkup) payload.reply_markup = replyMarkup;
  return telegramApi_(token, payload);
}

function answerCallbackSafe_(token, callbackQueryId, text) {
  try {
    const payload = { method: 'answerCallbackQuery', callback_query_id: callbackQueryId };
    if (text) payload.text = text;
    telegramApi_(token, payload);
    return true;
  } catch (err) { return false; }
}

function telegramSendSafe_(token, chatId, text, replyMarkup) {
  try { telegramSend_(token, chatId, text, replyMarkup); return true; }
  catch (err) { return false; }
}

function sendSafe_(token, chatId, text) {
  try { telegramSend_(token, chatId, text); } catch (err) {}
}

function telegramApi_(token, payload) {
  const method = payload.method;
  const body = Object.assign({}, payload);
  delete body.method;
  const response = UrlFetchApp.fetch('https://api.telegram.org/bot' + encodeURIComponent(token) + '/' + method, {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify(body),
    muteHttpExceptions: true,
  });
  const status = response.getResponseCode();
  let parsed;
  try { parsed = JSON.parse(response.getContentText()); }
  catch (err) { throw new Error('Telegram returned an invalid response.'); }
  if (status < 200 || status >= 300 || !parsed.ok) throw new Error('Telegram request failed: ' + method);
  return parsed;
}

function requiredProperty_(key) {
  const value = PropertiesService.getScriptProperties().getProperty(key);
  if (!value) throw new Error('Missing required Script Property: ' + key);
  return value;
}

function parseOffset_(text) {
  if (!/^\d+$/.test(text)) throw new Error('Invalid Telegram update offset.');
  const value = Number(text);
  if (!Number.isSafeInteger(value)) throw new Error('Invalid Telegram update offset.');
  return value;
}
