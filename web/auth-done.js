// Runs on the /auth/callback page after a successful tsidp sign-in: keep the new session where the app keeps its token, then open the app.
localStorage.token = document.body.dataset.t;
location.replace('/');
