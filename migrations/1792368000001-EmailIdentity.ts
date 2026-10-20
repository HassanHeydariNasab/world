import type { MigrationInterface, QueryRunner } from 'typeorm';

export class EmailIdentity1792368000001 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('CREATE UNIQUE INDEX players_email_casefold ON players (lower(email))');
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP INDEX players_email_casefold');
  }
}
