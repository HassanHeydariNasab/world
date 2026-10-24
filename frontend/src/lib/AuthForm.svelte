<script lang="ts">
  import { beforeNavigate, goto } from '$app/navigation';
  import { ArrowLeft, LogIn, UserRoundPlus } from '@lucide/svelte';
  import { request, errorMessage } from './world.ts';

  let { signup = false }: { signup?: boolean } = $props();
  let email = $state('');
  let password = $state('');
  let name = $state('');
  let busy = $state(false);
  let error = $state('');

  beforeNavigate(({ cancel }) => {
    if (busy) cancel();
  });

  async function authenticate(event: SubmitEvent) {
    event.preventDefault();
    if (busy) return;
    if (new TextEncoder().encode(password).length > 72) {
      error = 'Password is too long. Please use a shorter password.';
      return;
    }
    busy = true;
    error = '';
    try {
      await request(signup ? 'auth/signup' : 'auth/login', {
        email: email.trim().toLowerCase(),
        password,
        ...(signup ? { name } : {}),
      });
      password = '';
      busy = false;
      await goto('/world');
    } catch (cause) {
      error = errorMessage(cause);
    } finally {
      busy = false;
    }
  }
</script>

<main class="play entry">
  <div class="entry-intro">
    <h1>{signup ? 'Take your place in World.' : 'Return to your world.'}</h1>
    <p class="muted">
      {signup
        ? 'Join a civilization in the making. Explore, survive, and leave something for others to discover.'
        : 'The world keeps moving while you’re away. Log in to rejoin it.'}
    </p>
  </div>
  <div class="entry-panel">
    <a class="text-button entry-back" href="/"><ArrowLeft size={14} />Back to World</a>
    <div class="section-title">
      <h2>
        {#if signup}<UserRoundPlus size={16} />Create account{:else}<LogIn size={16} />Log in{/if}
      </h2>
    </div>
    <form class="entry-form" onsubmit={authenticate}>
      {#if signup}<label>
          Player name <span class="muted small">Optional</span>
          <input name="name" bind:value={name} autocomplete="nickname" />
        </label>{/if}
      <label
        >Email<input
          name="email"
          type="email"
          bind:value={email}
          autocomplete="email"
          required
        /></label
      >
      <label
        >Password<input
          name="password"
          type="password"
          bind:value={password}
          autocomplete={signup ? 'new-password' : 'current-password'}
          required
        /></label
      >
      {#if error}<p class="error" role="alert">{error}</p>{/if}
      <button class="primary" disabled={busy}
        >{busy
          ? signup
            ? 'Creating account…'
            : 'Logging in…'
          : signup
            ? 'Create account'
            : 'Log in'}</button
      >
    </form>
    <p class="auth-switch muted">
      {signup ? 'Already have an account?' : 'New to World?'}
      <a class="text-button" href={signup ? '/login' : '/signup'}
        >{signup ? 'Log in' : 'Create account'}</a
      >
    </p>
  </div>
</main>
