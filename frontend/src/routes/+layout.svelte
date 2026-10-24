<script lang="ts">
  import '../app.css';
  let { children } = $props();
</script>

<svelte:head>
  <meta
    name="description"
    content="A civilization emulation shaped by its players. Gather food, leave a written record, and find your place among others."
  />
</svelte:head>
{@render children()}
