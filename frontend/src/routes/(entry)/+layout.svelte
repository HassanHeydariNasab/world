<script lang="ts">
  import { onMount } from 'svelte';
  import { goto } from '$app/navigation';
  import { Globe } from '@lucide/svelte';
  import GuideBooks from '../../lib/GuideBooks.svelte';
  import { serverUrl } from '../../lib/world.ts';

  let { children } = $props();
  onMount(() => {
    const controller = new AbortController();
    void fetch(serverUrl('/me'), {
      credentials: 'include',
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
    })
      .then((response) => {
        if (response.ok && !controller.signal.aborted) void goto('/world', { replaceState: true });
      })
      .catch(() => {});
    return () => controller.abort();
  });
</script>

<div class="shell">
  <header class="header">
    <a class="wordmark" href="/" aria-label="World home">
      <Globe size={24} strokeWidth={1.6} />world<span>.</span>
    </a>
  </header>
  <GuideBooks />
  {@render children()}
</div>
