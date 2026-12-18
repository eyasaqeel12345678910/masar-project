function masarRunSafeSwitch() {
  var result = masarSwitchToFixedWebhook();
  console.log("safe switch result: " + JSON.stringify(result));
}

function masarLogSyntheticWebhookProbe() {
  var result = masarProbeFixedWorker();
  console.log("synthetic webhook probe HTTP status: " + result.status);
}
