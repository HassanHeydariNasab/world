<script lang="ts">
  import { BookOpen, Users, X } from '@lucide/svelte';

  let rulesDialog: HTMLDialogElement;
  let rolesDialog: HTMLDialogElement;
</script>

<nav class="books" aria-label="World guides">
  <button class="text-button" onclick={() => rulesDialog.showModal()}>
    <BookOpen size={15} aria-hidden="true" />Rule book
  </button>
  <button class="text-button" onclick={() => rolesDialog.showModal()}>
    <Users size={15} aria-hidden="true" />Role book
  </button>
</nav>

<dialog bind:this={rulesDialog} aria-labelledby="rule-book-title">
  <header class="book-heading">
    <h1 id="rule-book-title">Rule book</h1>
    <form method="dialog">
      <button class="icon-button" aria-label="Close rule book"><X size={19} /></button>
    </form>
  </header>
  <p class="muted">The shared rules of World. Every player lives by the same mechanics.</p>
  <section>
    <h2>Move and gather</h2>
    <p>
      Click an adjacent tile, or use the arrow keys or WASD, to move one tile up, down, left, or
      right. Each successful move costs 1 health. You cannot move diagonally or enter another
      player’s tile.
    </p>
    <p>
      Entering a tile automatically picks up its document or as much food as you can carry. Any
      leftover food stays on the ground. Standing still or eating on a food tile does not collect
      more: leave and enter again. Your food limit appears beside your food count.
    </p>
  </section>
  <section>
    <h2>Eat and survive</h2>
    <p>
      One food restores 1 health, up to 100. Enter an amount and choose Eat; only the food needed is
      consumed. Standing still costs no health, and food does not spoil. Gathering means collecting
      existing food; there is no planting or farming timer.
    </p>
  </section>
  <section>
    <h2>Drop and trade</h2>
    <p>
      Drop food or a carried document on your current tile, then step away so someone else can enter
      and collect it. Each tile holds one ground item: a food pile or a document. Food drops add
      only what fits in the pile; the rest stays with you. Documents need an empty ground slot.
    </p>
    <p>
      Nobody can directly take what a living player carries. Anything on the ground can be collected
      by whoever reaches it. Trades and payments depend on trust; promises are not enforced
      automatically.
    </p>
  </section>
  <section>
    <h2>Write and exchange documents</h2>
    <p>
      Use + beside Documents to write a message, agreement, receipt, or other text. You can carry
      any number of documents, each up to 4 MiB of text. The current carrier can read, edit, delete,
      or drop a document, even if someone else wrote it. Papers are not proof of authenticity, and
      edits replace the previous text.
    </p>
    <p>Communicate through documents and player names; there is no separate chat.</p>
  </section>
  <section>
    <h2>Combat and death</h2>
    <p>
      Select a player exactly one tile up, down, left, or right and choose Attack. Each attack
      removes 1 health from both you and the target. Either or both players can die. There are no
      combat levels or class bonuses.
    </p>
    <p>
      At zero health, your carried food and documents scatter onto available ground tiles. You
      immediately respawn far away as the same player with 100 health and an empty inventory. Others
      can collect the dropped items.
    </p>
  </section>
  <section>
    <h2>The world continues while you are away</h2>
    <p>
      Closing the page or signing out leaves your player in the world. You remain attackable and do
      not automatically eat or defend yourself. Death and respawn still happen while you are away.
      If a connection fails during an action, check your position and inventory before trying it
      again.
    </p>
  </section>
</dialog>

<dialog bind:this={rolesDialog} aria-labelledby="role-book-title">
  <header class="book-heading">
    <h1 id="role-book-title">Role book</h1>
    <form method="dialog">
      <button class="icon-button" aria-label="Close role book"><X size={19} /></button>
    </form>
  </header>
  <p class="muted">
    Choose what you do. These are ideas for player-created roles, with no selection screen, special
    abilities, or exclusive permissions. Combine them or invent your own.
  </p>
  <section>
    <h2>Gatherer / farmer</h2>
    <p>
      Explore food patches, collect what you can carry, and build ground stockpiles for others.
      Budget food for the journey home. Farming is gathering, with no crops to plant.
    </p>
  </section>
  <section>
    <h2>Trader</h2>
    <p>
      Exchange food for documents or services. Write the terms, agree on a meeting place, and trade
      through drops and pickups. Start with small exchanges to build trust; neither side is forced
      to pay.
    </p>
  </section>
  <section>
    <h2>Courier</h2>
    <p>
      Carry messages, agreements, or food between players. Agree on the destination and payment in
      advance, and keep enough food for travel. A recipient must collect a dropped delivery; there
      is no direct inventory transfer.
    </p>
  </section>
  <section>
    <h2>Guard</h2>
    <p>
      Escort travelers, watch stockpiles, or organize with other players. Protect people through
      positioning and ordinary attacks. Fighting costs your own health, and protection requires you
      to act; there is no automatic defense.
    </p>
  </section>
  <section>
    <h2>Border police</h2>
    <p>
      Patrol a country’s player-declared border, check passports written as documents, and inspect
      imports and exports. Ask travelers to drop passports or goods for inspection, then return them
      through ordinary pickups. You must carry a document to read it; there is no automatic passport
      check or access to another player’s inventory. Enforce the country’s rules through
      cooperation, positioning, and ordinary combat.
    </p>
  </section>
  <section>
    <h2>Banker</h2>
    <p>
      Hold food reserves on ground tiles and hire guards to protect them. Keep records and issue
      money, cheques, or receipts using documents. Arrange deposits, withdrawals, and redemption
      through ordinary trades. Ground reserves can be stolen, documents can be edited by their
      carriers, and the value of your money or cheques depends on trust and your ability to repay.
    </p>
  </section>
  <section>
    <h2>Thief</h2>
    <p>
      Steal food and documents left on the ground, including papers players accept as money or
      cheques. You can also attack a player and seek the items scattered when they die. You cannot
      take items directly from a living player’s inventory. Guards and other players can fight back,
      and each attack costs you health too.
    </p>
  </section>
  <section>
    <h2>Army</h2>
    <p>
      Form a group of players to attack opponents together. Share the attacks among soldiers so one
      individual does not have to spend all their health defeating a target. Rotate injured soldiers
      out and let them eat before returning. Every attack still costs its attacker 1 health and
      removes 1 health from the target; teamwork helps soldiers survive but does not make them
      immune to death.
    </p>
  </section>
  <section>
    <h2>Scribe</h2>
    <p>
      Write news, histories, contracts, passports, or ledgers and pass them between players. Anyone
      carrying a paper can change it. Establish your own ways to check claims with the people
      involved.
    </p>
  </section>
  <section>
    <h2>Explorer</h2>
    <p>
      Scout food sources, routes, and meeting places. Record coordinates in documents and exchange
      your findings. Plan around your health and food supply: every step costs health.
    </p>
  </section>
  <section>
    <h2>King / elected ruler</h2>
    <p>
      Players elect a king by writing their votes in documents and handing them in for counting.
      Agree together on how to collect votes, check voters, and recognize the result. The elected
      king writes his or her commands in documents for others to carry and follow, coordinating the
      country’s rules, border police, guards, and army. Voting and counting are performed by
      players. Leadership, borders, citizenship, and currencies exist through player recognition;
      they grant no special engine authority.
    </p>
  </section>
  <p class="muted">
    To begin, change your player name to describe your offer, write a short document, and find
    someone willing to work with you. You can change roles whenever you like.
  </p>
</dialog>

<style>
  .books {
    display: flex;
    justify-content: flex-end;
    gap: 20px;
    padding-top: 16px;
    font-size: 13px;
  }
  dialog {
    width: min(640px, calc(100% - 32px));
    max-height: calc(100dvh - 32px);
    padding: 28px;
    border: 1px solid var(--line);
    border-radius: 3px;
    background: #f3f4ee;
    color: inherit;
    overflow-y: auto;
    overscroll-behavior: contain;
  }
  dialog::backdrop {
    background: rgb(24 37 29 / 55%);
  }
  .book-heading {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    margin-bottom: 12px;
  }
  section {
    margin-top: 24px;
  }
  h2 {
    font-size: 16px;
    margin-bottom: 8px;
  }
  p {
    font-size: 14px;
  }
  p + p,
  section + p {
    margin-top: 12px;
  }
  @media (max-width: 680px) {
    dialog {
      padding: 20px;
    }
  }
</style>
