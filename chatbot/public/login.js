const form = document.querySelector('#loginForm');
const password = document.querySelector('#password');
const errorMessage = document.querySelector('#loginError');
const toggle = document.querySelector('#togglePassword');

toggle.addEventListener('click', () => {
  const visible = password.type === 'text';
  password.type = visible ? 'password' : 'text';
  toggle.textContent = visible ? 'Show' : 'Hide';
  toggle.setAttribute('aria-label', visible ? 'Show password' : 'Hide password');
  password.focus();
});

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  errorMessage.hidden = true;
  const submit = form.querySelector('button[type="submit"]');
  submit.disabled = true;
  submit.querySelector('span').textContent = 'Signing in…';
  try {
    const response = await fetch('/api/login', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: password.value }),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || 'Could not sign in. Please try again.');
    window.location.assign('/');
  } catch (error) {
    errorMessage.textContent = error.message;
    errorMessage.hidden = false;
    password.select();
  } finally {
    submit.disabled = false;
    submit.querySelector('span').textContent = 'Continue';
  }
});
