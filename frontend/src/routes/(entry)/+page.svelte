<script lang="ts">
  import { LogIn, UserRoundPlus } from '@lucide/svelte';
</script>

<svelte:head><title>World — A civilization emulation</title></svelte:head>
<main class="play entry">
  <div class="entry-intro">
    <h1>A civilization emulation.</h1>
    <p class="muted">Gather food, leave a written record, and find your place among others.</p>
  </div>
  <div class="entry-panel">
    <section class="entry-choice" aria-labelledby="register-heading">
      <h2 id="register-heading"><UserRoundPlus size={16} />Take your place</h2>
      <p class="muted">Create a player and become part of the world.</p>
      <a class="button primary" href="/signup">Create account</a>
    </section>
    <section class="entry-choice" aria-labelledby="login-heading">
      <h2 id="login-heading"><LogIn size={16} />Return to your player</h2>
      <p class="muted">The world keeps moving while you’re away.</p>
      <a class="button" href="/login">Log in</a>
    </section>
  </div>
</main>
