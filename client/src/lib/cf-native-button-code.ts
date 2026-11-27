// Self-contained code pasted into ClickFunnels; no remote scripts or credentials.
export const CF_NATIVE_BUTTON_CODE = String.raw`<input type="hidden" data-fia-member-email value="{{contact.email_address}}">
<script>
(function () {
  if (window.__fiaToolkitNativeButtonReady) return;
  window.__fiaToolkitNativeButtonReady = true;
  var selector = '[data-fia-toolkit="login"]';
  var submitting = false;

  function prepareButtons() {
    document.querySelectorAll(selector).forEach(function (container) {
      var controls = [container].concat(Array.from(container.querySelectorAll('a,button')));
      controls.forEach(function (control) {
        if (control.tagName === 'A') {
          control.removeAttribute('href');
          control.removeAttribute('target');
          control.setAttribute('role', 'button');
          control.setAttribute('tabindex', '0');
        }
        if (control.tagName === 'BUTTON') control.setAttribute('type', 'button');
      });
    });
  }

  function activate(event) {
    if (!(event.target instanceof Element)) return;
    var button = event.target.closest(selector);
    if (!button) return;
    if (event.type === 'keydown' && event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.type === 'auxclick' || submitting) return;
    var field = document.querySelector('[data-fia-member-email]');
    var email = field ? field.value.trim() : '';
    var message = document.getElementById('fia-toolkit-login-message');
    if (!message) {
      message = document.createElement('p');
      message.id = 'fia-toolkit-login-message';
      message.setAttribute('role', 'alert');
      button.insertAdjacentElement('afterend', message);
    }
    if (!/^[^\s@{}<>]+@[^\s@{}<>]+\.[^\s@{}<>]+$/.test(email)) {
      message.textContent = 'Unable to read your member email. Please sign into the members area and try again. If this continues, contact support.';
      return;
    }
    message.textContent = '';
    var form = document.createElement('form');
    form.method = 'post';
    form.action = 'https://toolkit.fearlessmarketinglab.com/api/auth/cf-login-button';
    form.target = '_top';
    form.hidden = true;
    var input = document.createElement('input');
    input.type = 'hidden';
    input.name = 'email';
    input.value = email;
    form.appendChild(input);
    document.body.appendChild(form);
    submitting = true;
    try {
      HTMLFormElement.prototype.submit.call(form);
    } catch (error) {
      submitting = false;
      message.textContent = 'Unable to open the Toolkit. Please try again.';
    } finally {
      form.remove();
    }
  }

  document.addEventListener('click', activate, true);
  document.addEventListener('keydown', activate, true);
  document.addEventListener('auxclick', activate, true);
  window.addEventListener('pageshow', function () { submitting = false; });
  prepareButtons();
  new MutationObserver(prepareButtons).observe(document.documentElement, {
    childList: true, subtree: true, attributes: true,
    attributeFilter: ['href', 'data-fia-toolkit']
  });
})();
</script>`;
