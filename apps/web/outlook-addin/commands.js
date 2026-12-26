// Read-status picture for mail written in Outlook. The server puts the page
// address in front of this file as RAVEN_ORIGIN.
//
// Runs when a message is opened for writing. It asks the server for a picture
// address and registers it, so Outlook adds it by itself when the person sends.
// Nothing here reads what is written, and nothing waits for the person.
(function () {
  var ADDRESS_PATH = "/api/mail-add-ins/outlook/token";
  // Outlook gives an event handler a few seconds. Stay far below that.
  var HARD_LIMIT_MS = 3000;
  var REQUEST_LIMIT_MS = 2500;

  function onMessageComposeHandler(event) {
    var finished = false;
    var timer = setTimeout(finish, HARD_LIMIT_MS);

    function finish() {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try {
        event.completed();
      } catch (error) {
        // Nothing to tell the person.
      }
    }

    try {
      register(function () {
        return finished;
      }).then(finish, finish);
    } catch (error) {
      finish();
    }
  }

  function register(isFinished) {
    var body = Office.context.mailbox.item.body;
    return isHtml(body).then(function (html) {
      if (!html || isFinished()) return;
      // An earlier registration of a reopened draft must not stay.
      return setAppend(body, null)
        .then(function () {
          return isFinished() ? "" : fetchAddress();
        })
        .then(function (address) {
          if (!address || isFinished()) return;
          return setAppend(
            body,
            '<img src="' + address + '" width="1" height="1" alt="">',
          );
        });
    });
  }

  function isHtml(body) {
    return new Promise(function (resolve) {
      body.getTypeAsync(function (result) {
        resolve(
          result.status === Office.AsyncResultStatus.Succeeded &&
            result.value === Office.CoercionType.Html,
        );
      });
    });
  }

  function setAppend(body, data) {
    return new Promise(function (resolve) {
      var options = { coercionType: Office.CoercionType.Html };
      body.appendOnSendAsync(data, options, function () {
        resolve();
      });
    });
  }

  function fetchAddress() {
    var controller =
      typeof AbortController === "function" ? new AbortController() : null;
    var abortTimer = setTimeout(function () {
      if (controller) controller.abort();
    }, REQUEST_LIMIT_MS);

    return OfficeRuntime.auth
      .getAccessToken({
        allowSignInPrompt: false,
        allowConsentPrompt: false,
        forMSGraphAccess: false,
      })
      .then(function (token) {
        return fetch(RAVEN_ORIGIN + ADDRESS_PATH, {
          method: "POST",
          headers: { Authorization: "Bearer " + token },
          signal: controller ? controller.signal : undefined,
        });
      })
      .then(function (response) {
        return response.status === 200 ? response.text() : "";
      })
      .then(function (text) {
        var address = String(text).trim();
        var ours = address.indexOf(RAVEN_ORIGIN + "/t/") === 0;
        return ours && /^[A-Za-z0-9:/._-]+$/.test(address) ? address : "";
      })
      .then(
        function (address) {
          clearTimeout(abortTimer);
          return address;
        },
        function () {
          clearTimeout(abortTimer);
          return "";
        },
      );
  }

  Office.actions.associate("onMessageComposeHandler", onMessageComposeHandler);
})();
