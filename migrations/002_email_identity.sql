CREATE UNIQUE INDEX players_email_casefold ON players (lower(email));
