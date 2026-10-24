<script lang="ts">
  import { FileText, Wheat } from '@lucide/svelte';
  import Avatar from './Avatar.svelte';
  import { distance, positionKey, type Player, type Position, type View } from './world.ts';
  let {
    player,
    view,
    avatarRefresh,
    selected,
    disabled,
    onselect,
    onmove,
  }: {
    player: Player;
    view: View;
    avatarRefresh: Record<string, number>;
    selected: Position | null;
    disabled: boolean;
    onselect: (position: Position) => void;
    onmove: (dx: number, dy: number) => void;
  } = $props();
  const radius = 8,
    side = radius * 2 + 1;
  let tiles = $derived(new Map(view.tiles.map((tile) => [positionKey(tile.position), tile])));
  let cells = $derived(
    Array.from({ length: side * side }, (_, i) => ({
      x: player.position.x + (i % side) - radius,
      y: player.position.y + Math.floor(i / side) - radius,
    })),
  );
</script>

<div class="map" role="group" aria-label="World map. Click an empty adjacent tile to move.">
  {#each cells as position (positionKey(position))}
    {@const tile = tiles.get(positionKey(position))}
    {@const own = tile?.player?.id === player.id}
    {@const adjacent = distance(player.position, position) === 1}
    {@const outside =
      position.x < view.bounds.minX ||
      position.x > view.bounds.maxX ||
      position.y < view.bounds.minY ||
      position.y > view.bounds.maxY}
    {@const label = `${position.x}, ${position.y}${own ? ', you' : tile?.player ? `, ${tile.player.name || 'Unnamed player'}, health ${tile.player.health}` : ''}${tile?.item ? `, ${tile.item.food} food` : ''}${tile?.documentId ? ', document' : ''}${outside ? ', beyond world boundary' : ''}`}
    <button
      type="button"
      class="tile"
      style:background-color={tile?.color}
      class:own
      class:outside
      class:adjacent
      class:chosen={selected && positionKey(selected) === positionKey(position)}
      aria-label={label}
      title={label}
      tabindex={adjacent || own ? 0 : -1}
      onclick={() => {
        onselect(position);
        if (adjacent && !tile?.player && !outside && !disabled)
          onmove(position.x - player.position.x, position.y - player.position.y);
      }}
    >
      {#if tile?.item}<span class="food"><Wheat aria-hidden="true" /></span>{/if}
      {#if tile?.documentId}<span class="paper"><FileText aria-hidden="true" /></span>{/if}
      {#if tile?.player}<span class="person" class:dead={tile.player.health === 0}
          ><Avatar
            url={tile.player.avatarUrl}
            dead={tile.player.health === 0}
            refresh={avatarRefresh[tile.player.id]}
          /></span
        >{/if}
    </button>
  {/each}
</div>

<style>
  .map {
    display: grid;
    grid-template-columns: repeat(17, minmax(0, 1fr));
    grid-template-rows: repeat(17, minmax(0, 1fr));
    aspect-ratio: 1;
    border-top: 1px solid #c6cfbf;
    border-left: 1px solid #c6cfbf;
    background: #e4eadb;
  }
  @media (min-width: 681px) {
    .map {
      /* Reserve the header, page padding, and selected-tile details. */
      max-width: calc(100dvh - 182px);
    }
  }
  .tile {
    position: relative;
    display: grid;
    place-items: center;
    padding: 0;
    min-width: 0;
    border: 0;
    border-right: 1px solid #c6cfbf;
    border-bottom: 1px solid #c6cfbf;
    background: #e7ecdf;
    border-radius: 0;
    cursor: crosshair;
  }
  .tile:nth-child(4n + 3) {
    background: #e3e9da;
  }
  .tile.adjacent {
    background: #d3dfc6;
    cursor: pointer;
  }
  .tile:hover,
  .tile.chosen {
    box-shadow: inset 0 0 0 2px #596e43;
    z-index: 1;
  }
  .tile:focus-visible {
    outline: 3px solid #2859bd;
    outline-offset: -3px;
    z-index: 2;
  }
  .tile.outside {
    background: repeating-linear-gradient(135deg, #cbd2c5, #cbd2c5 2px, #d5dbcf 2px, #d5dbcf 7px);
  }
  .tile.own {
    background: #ced9ed;
  }
  .person {
    display: grid;
    place-items: center;
    width: 66%;
    aspect-ratio: 1;
    border-radius: 50%;
    background: #f7f8f1;
    border: 1px solid #687962;
    z-index: 1;
  }
  .own .person {
    background: #2859bd;
    color: #fff;
    border-color: #2859bd;
  }
  .person.dead {
    background: #c3c8bd;
    color: #435047;
  }
  .person :global(svg) {
    width: 78%;
    height: 78%;
  }
  .food,
  .paper {
    position: absolute;
    width: 49%;
    height: 49%;
    color: #4b682c;
  }
  .paper {
    color: #655c3c;
  }
  .food :global(svg),
  .paper :global(svg) {
    width: 100%;
    height: 100%;
    stroke-width: 2.4;
  }
  .food :global(svg) {
    filter: drop-shadow(1px 0 0 #fff) drop-shadow(-1px 0 0 #fff) drop-shadow(0 1px 0 #fff)
      drop-shadow(0 -1px 0 #fff);
  }
  .tile:has(.person) .food,
  .tile:has(.person) .paper {
    bottom: 2%;
    right: 2%;
    width: 35%;
    height: 35%;
    z-index: 2;
  }
</style>
