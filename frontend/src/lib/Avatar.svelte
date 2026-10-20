<script lang="ts">
  import { UserRound, X } from '@lucide/svelte';
  import { serverUrl } from './world.ts';
  let { url, dead = false }: { url?: string | null; dead?: boolean } = $props();
  let failed = $state(false);
  $effect(() => {
    url;
    failed = false;
  });
</script>

{#if url && !failed}<img src={serverUrl(url).href} alt="" onerror={() => (failed = true)} />
{:else if dead}<X aria-hidden="true" />{:else}<UserRound aria-hidden="true" />{/if}

<style>
  img {
    width: 100%;
    height: 100%;
    border-radius: inherit;
    object-fit: cover;
    display: block;
  }
  :global(.person.dead) img {
    filter: grayscale(1);
    opacity: 0.55;
  }
</style>
