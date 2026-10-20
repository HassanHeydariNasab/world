import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AuthorityIdentity1792368000002 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE world_storage (
        singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
        authority_id uuid NOT NULL DEFAULT gen_random_uuid(),
        initialized boolean NOT NULL DEFAULT false
      )
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE world_storage');
  }
}
