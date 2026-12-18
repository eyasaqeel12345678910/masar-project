function doPost(e) {
  var accepted = false;
  try {
    if (e && e.postData && typeof e.postData.contents === "string") {
      var result = MasarCore.masarReceiveWebhook(e.postData.contents);
      accepted = !!(result && result.accepted === true);
    }
  } catch (_) {}
  return ContentService.createTextOutput(JSON.stringify({ok: accepted})).setMimeType(ContentService.MimeType.JSON);
}
