<script lang="ts">
  import { onMount } from 'svelte';
  import {
    Globe,
    ImagePlus,
    LogOut,
    Heart,
    Wheat,
    Utensils,
    ArrowBigDown,
    FileText,
    Plus,
    StickyNotes,
    Trash2,
    Save,
    RotateCcw,
    Swords,
    UserRound,
    X,
  } from '@lucide/svelte';
  import Avatar from '../lib/Avatar.svelte';
  import WorldMap from '../lib/WorldMap.svelte';
  import { WorldConnection } from '../lib/connection.ts';
  import {
    distance,
    positionKey,
    request,
    serverUrl,
    RequestError,
    errorMessage,
    type PlayerState,
    type View,
    type Paper,
    type Position,
  } from '../lib/world.ts';
  import '../app.css';

  let current = $state<PlayerState | null>(null);
  let view = $state<View | null>(null);
  let booting = $state(true);
  let busy = $state(false);
  let connected = $state(false);
  let error = $state('');
  let signup = $state(false);
  let email = $state('');
  let password = $state('');
  let name = $state('');
  let rename = $state('');
  let amount = $state(10);
  let selected = $state<Position | null>(null);
  let paper = $state<Paper | null>(null);
  let draft = $state('');
  let editorOpen = $state(false);
  let paperStale = $state(false);
  let deleteConfirm = $state(false);
  let avatarInput = $state<HTMLInputElement>();
  let connection: WorldConnection | undefined;
  $effect(() => {
    if (current?.player.health === 0) {
      paper = null;
      draft = '';
      editorOpen = false;
      paperStale = false;
      deleteConfirm = false;
    }
  });
  async function uploadAvatar(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    if (!file || locked) {
      input.value = '';
      return;
    }
    if (file.size > 2 * 1024 * 1024) {
      error = 'Avatar images must be at most 2 MiB.';
      input.value = '';
      return;
    }
    busy = true;
    error = '';
    try {
      const response = await fetch(serverUrl('/avatar'), {
        credentials: 'include',
        method: 'POST',
        headers: { 'content-type': file.type },
        body: file,
        signal: AbortSignal.timeout(25_000),
      });
      const result = await response.json();
      if (!response.ok) throw new RequestError(response.status, result.error, result.uncertain);
      if (current)
        current = { ...current, player: { ...current.player, avatarUrl: result.avatarUrl } };
    } catch (cause) {
      showError(cause);
    } finally {
      busy = false;
      input.value = '';
    }
  }
  let locked = $derived(busy || !connected);
  let alive = $derived(!!current && current.player.health > 0);
  let dirty = $derived(editorOpen && draft !== (paper?.content ?? ''));
  let selectedTile = $derived(
    view?.tiles.find((tile) => selected && positionKey(tile.position) === positionKey(selected)),
  );
  let others = $derived(
    view?.tiles.filter((tile) => tile.player && tile.player.id !== current?.player.id) ?? [],
  );

  function connect() {
    connection?.close();
    const url = serverUrl('/socket');
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    connection = new WorldConnection(url.href, {
      state(next, nearby) {
        if (!current) rename = next.player.name;
        current = next;
        view = nearby;
        booting = false;
      },
      status(value) {
        connected = value;
        if (!value) booting = false;
      },
      ended() {
        current = null;
        view = null;
        booting = false;
      },
    });
  }
  function showError(cause: unknown) {
    error = errorMessage(cause);
    if (cause instanceof RequestError && cause.code === 'stale_document') paperStale = true;
  }
  async function authenticate(event: SubmitEvent) {
    event.preventDefault();
    if (busy) return;
    if (new TextEncoder().encode(password).length > 72) {
      error = 'Password must be at most 72 UTF-8 bytes.';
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
      booting = true;
      connect();
    } catch (cause) {
      showError(cause);
    } finally {
      busy = false;
    }
  }
  async function act(path: string, body: unknown): Promise<Record<string, any> | undefined> {
    if (locked || !connection) return;
    busy = true;
    error = '';
    try {
      const result = await connection.command<Record<string, any>>(path, body);
      if (result.player && current)
        current = { ...current, player: { ...current.player, ...result.player } };
      return result;
    } catch (cause) {
      showError(cause);
    } finally {
      busy = false;
    }
  }
  function move(dx: number, dy: number) {
    if (current && alive) void act('move', { from: { ...current.player.position }, dx, dy });
  }
  function keydown(event: KeyboardEvent) {
    if (
      !current ||
      locked ||
      !alive ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      (event.target as HTMLElement).closest('input, textarea, select, [contenteditable="true"]')
    )
      return;
    const directions: Record<string, [number, number]> = {
      ArrowUp: [0, -1],
      w: [0, -1],
      ArrowDown: [0, 1],
      s: [0, 1],
      ArrowLeft: [-1, 0],
      a: [-1, 0],
      ArrowRight: [1, 0],
      d: [1, 0],
    };
    const vector = directions[event.key];
    if (vector) {
      event.preventDefault();
      if (!event.repeat) move(...vector);
    }
  }
  function newPaper() {
    if (dirty && !window.confirm('Discard unsaved text?')) return;
    paper = null;
    draft = '';
    paperStale = false;
    deleteConfirm = false;
    editorOpen = true;
  }
  async function readPaper(id: string) {
    if (locked || (dirty && !window.confirm('Discard unsaved text and reload?'))) return;
    const result = await act('documents/read', { id });
    if (result && current && current.player.health > 0) {
      paper = result as Paper;
      draft = paper.content;
      paperStale = false;
      editorOpen = true;
      deleteConfirm = false;
    }
  }
  async function savePaper() {
    const savedContent = draft;
    const result = await act(
      paper ? 'documents/edit' : 'documents/create',
      paper
        ? { id: paper.id, expectedRef: paper.contentRef, content: savedContent }
        : { content: savedContent },
    );
    if (result && current && current.player.health > 0) {
      paper = { id: result.id, contentRef: result.contentRef, content: savedContent };
      paperStale = false;
    }
  }
  async function releasePaper(remove: boolean) {
    if (!paper || (dirty && !window.confirm('Discard unsaved text and continue?'))) return;
    const result = await act(remove ? 'documents/delete' : 'documents/drop', { id: paper.id });
    if (result) {
      editorOpen = false;
      paper = null;
      draft = '';
      deleteConfirm = false;
    }
  }
  async function signout() {
    if (dirty && !window.confirm('Sign out and discard unsaved text?')) return;
    if (await act('auth/logout', {})) {
      connection?.close();
      current = null;
      view = null;
      connected = false;
      paper = null;
      editorOpen = false;
      draft = '';
      error = '';
    }
  }
  function beforeUnload(event: BeforeUnloadEvent) {
    if (dirty) {
      event.preventDefault();
      event.returnValue = '';
    }
  }
  onMount(() => {
    connect();
    return () => connection?.close();
  });
</script>

<svelte:head
  ><title>World</title><meta name="description" content="A shared persistent world." /></svelte:head
>
<svelte:window onkeydown={keydown} onbeforeunload={beforeUnload} />

<div class="shell">
  <header class="header">
    <a class="wordmark" href="/" aria-label="World home"
      ><Globe size={24} strokeWidth={1.6} />world<span>.</span></a
    >
    {#if current}<div class="player-bar">
        <span
          class="connection"
          class:offline={!connected}
          title={connected ? 'Live' : 'Reconnecting'}
          aria-label={connected ? 'Live' : 'Reconnecting'}
        ></span><strong>{current.player.name || 'Unnamed player'}</strong><span class="coordinates"
          >{current.player.position.x}, {current.player.position.y}</span
        ><button
          class="icon-button"
          aria-label="Sign out"
          title="Sign out"
          disabled={locked}
          onclick={signout}><LogOut size={17} /></button
        >
      </div>{/if}
  </header>
  {#if booting}<main class="connecting" aria-busy="true">Connecting…</main>
  {:else if !current}
    <main class="entry-form">
      <h1>{signup ? 'Create a player' : 'Sign in'}</h1>
      <form onsubmit={authenticate}>
        {#if signup}<label
            >Name<input name="name" bind:value={name} autocomplete="nickname" /></label
          >{/if}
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
            minlength="12"
            required
          /></label
        >
        {#if signup}<p class="muted small">12+ characters, at most 72 UTF-8 bytes.</p>{/if}
        {#if error}<p class="error" role="alert">{error}</p>{/if}
        <button class="primary" disabled={busy}
          >{busy ? 'Connecting…' : signup ? 'Create player' : 'Sign in'}</button
        >
      </form>
      <button
        class="text-button auth-switch"
        disabled={busy}
        onclick={() => {
          signup = !signup;
          error = '';
        }}>{signup ? 'Sign in instead' : 'Create an account'}</button
      >
      {#if dirty}<details class="recovered">
          <summary>Unsaved document</summary><textarea
            aria-label="Recovered draft"
            bind:value={draft}></textarea>
        </details>{/if}
    </main>
  {:else}
    <main class="play">
      {#if error}<div class="error-banner" role="alert">
          <p>{error}</p>
          <button class="icon-button" aria-label="Dismiss error" onclick={() => (error = '')}
            ><X size={16} /></button
          >
        </div>{/if}
      {#if !connected}<p class="connection-message" role="status">Reconnecting…</p>{/if}
      {#if !alive}<div class="death-banner">
          <span>Your player has died.</span><button
            class="primary"
            disabled={locked}
            onclick={() => act('respawn', {})}><RotateCcw size={16} />Respawn</button
          >
        </div>{/if}
      <div class="play-layout">
        <section class="terrain" aria-label="World map">
          {#if view}<WorldMap
              player={current.player}
              {view}
              {selected}
              disabled={locked || !alive}
              onselect={(position) => (selected = position)}
              onmove={move}
            />{/if}
          {#if selected}<div class="tile-detail">
              <span class="coordinates">{selected.x}, {selected.y}</span><span
                >{[
                  selectedTile?.player ? selectedTile.player.name || 'Unnamed player' : '',
                  selectedTile?.item ? `${selectedTile.item.food} food` : '',
                  selectedTile?.documentId ? 'Document' : '',
                ]
                  .filter(Boolean)
                  .join(' · ')}</span
              >{#if selectedTile?.player && selectedTile.player.id !== current.player.id}<button
                  class="danger"
                  disabled={locked ||
                    !alive ||
                    selectedTile.player.health === 0 ||
                    distance(current.player.position, selectedTile.position) !== 1}
                  onclick={() => act('attack', { targetId: selectedTile?.player?.id })}
                  ><Swords size={15} />Attack</button
                >{/if}
            </div>{/if}
        </section>
        <aside class="sidebar">
          <section class="supplies" aria-label="Supplies">
            <div class="stats">
              <div>
                <span><Heart size={15} />Health</span><strong
                  class:low={current.player.health <= 20}
                  >{current.player.health}<small>/100</small></strong
                >
              </div>
              <div>
                <span><Wheat size={15} />Food</span><strong
                  >{current.player.food}<small>/{current.foodCapacity}</small></strong
                >
              </div>
            </div>
            <form
              class="food-form"
              onsubmit={(event) => {
                event.preventDefault();
                void act('eat', { amount });
              }}
            >
              <input
                aria-label="Food amount"
                type="number"
                min="1"
                step="1"
                required
                bind:value={amount}
              /><button
                class="primary"
                title="Eat food"
                disabled={locked ||
                  !alive ||
                  !current.player.food ||
                  current.player.health === 100 ||
                  !Number.isSafeInteger(amount) ||
                  amount < 1}><Utensils size={15} />Eat</button
              ><button
                type="button"
                title="Drop food"
                disabled={locked ||
                  !alive ||
                  !current.player.food ||
                  !Number.isSafeInteger(amount) ||
                  amount < 1}
                onclick={() => act('drop-food', { amount })}><ArrowBigDown size={15} />Drop</button
              >
            </form>
          </section>
          <section class="documents">
            <div class="section-title">
              <h2>
                <FileText size={16} />Documents
                <span class="count">{current.documents.length}</span>
              </h2>
              <button
                class="icon-button"
                aria-label="New document"
                title="New document"
                disabled={locked || !alive}
                onclick={newPaper}><Plus size={18} /></button
              >
            </div>
            {#if !current.documents.length}<p class="empty-copy">No documents</p>{:else}<div
                class="document-list"
              >
                {#each current.documents as id}<button
                    class:active={paper?.id === id}
                    disabled={locked}
                    onclick={() => readPaper(id)}
                    ><FileText size={15} /><span>{id.slice(0, 8)}</span></button
                  >{/each}
              </div>{/if}
            {#if editorOpen}<div class="editor">
                <textarea
                  aria-label={paper ? `Document ${paper.id.slice(0, 8)}` : 'New document'}
                  rows="7"
                  bind:value={draft}
                  placeholder="Write something…"
                  readonly={!alive}></textarea>
                <div class="editor-toolbar">
                  <span class="small muted">{dirty ? 'Unsaved' : 'Saved'}</span>
                  <div>
                    <button
                      class="icon-button primary"
                      aria-label={paper ? 'Save changes' : 'Create document'}
                      title="Save"
                      disabled={locked ||
                        !alive ||
                        paperStale ||
                        (!!paper && !current.documents.includes(paper.id))}
                      onclick={savePaper}><Save size={16} /></button
                    >{#if paper}<button
                        class="icon-button"
                        aria-label="Copy saved document"
                        title="Copy saved document"
                        disabled={locked ||
                          !alive ||
                          paperStale ||
                          !current.documents.includes(paper.id)}
                        onclick={() =>
                          act('documents/copy', { id: paper?.id, expectedRef: paper?.contentRef })}
                        ><StickyNotes size={16} /></button
                      ><button
                        class="icon-button"
                        aria-label="Drop document"
                        title="Drop document"
                        disabled={locked || !alive || !current.documents.includes(paper.id)}
                        onclick={() => releasePaper(false)}><ArrowBigDown size={16} /></button
                      ><button
                        class="icon-button danger"
                        aria-label="Delete document"
                        title="Delete document"
                        disabled={locked || !alive || !current.documents.includes(paper.id)}
                        onclick={() => (deleteConfirm = !deleteConfirm)}
                        ><Trash2 size={16} /></button
                      ><button
                        class="icon-button"
                        aria-label="Reload saved text"
                        title="Reload saved text"
                        disabled={locked || !current.documents.includes(paper.id)}
                        onclick={() => paper && readPaper(paper.id)}><RotateCcw size={16} /></button
                      >{/if}
                  </div>
                </div>
                {#if deleteConfirm}<div class="delete-confirm">
                    <span>Delete this document?</span><button
                      class="danger"
                      disabled={locked}
                      onclick={() => releasePaper(true)}>Delete</button
                    ><button onclick={() => (deleteConfirm = false)}>Cancel</button>
                  </div>{/if}
              </div>{/if}
          </section>
          {#if others.length}<section class="nearby" aria-label="Nearby players">
              {#each others as tile}<div class="nearby-player">
                  <button class="player-select" onclick={() => (selected = tile.position)}
                    ><UserRound size={16} /><span
                      ><strong>{tile.player?.name || 'Unnamed player'}</strong><small
                        >{tile.player?.health} health · {tile.position.x}, {tile.position.y}</small
                      ></span
                    ></button
                  ><button
                    class="icon-button danger"
                    aria-label={`Attack ${tile.player?.name || 'player'}`}
                    title="Attack"
                    disabled={locked ||
                      !alive ||
                      !tile.player?.health ||
                      distance(current.player.position, tile.position) !== 1}
                    onclick={() => act('attack', { targetId: tile.player?.id })}
                    ><Swords size={17} /></button
                  >
                </div>{/each}
            </section>{/if}
          <div class="avatar-profile">
            <span class="avatar-preview"><Avatar url={current.player.avatarUrl} /></span>
            <button
              aria-label="Upload avatar"
              title="Upload avatar"
              disabled={locked}
              onclick={() => avatarInput?.click()}><ImagePlus size={16} />Avatar</button
            >
            <input
              type="file"
              accept="image/jpeg,image/png,image/webp"
              bind:this={avatarInput}
              onchange={uploadAvatar}
              hidden
              aria-label="Avatar image"
            />
          </div>
          <form
            class="identity"
            onsubmit={(event) => {
              event.preventDefault();
              void act('rename', { name: rename });
            }}
          >
            <input aria-label="Player name" placeholder="Player name" bind:value={rename} /><button
              aria-label="Save player name"
              disabled={locked || !alive}>Save</button
            >
          </form>
        </aside>
      </div>
    </main>
  {/if}
</div>
