import type { MigrationInterface, QueryRunner } from 'typeorm';

export class PlayerAvatar1792454400000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE players ADD COLUMN avatar_key text');
  }
  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE players DROP COLUMN avatar_key');
  }
}
