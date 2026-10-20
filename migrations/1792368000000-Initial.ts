import type { MigrationInterface, QueryRunner } from 'typeorm';

export class Initial1792368000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE players (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        email text NOT NULL UNIQUE,
        password_hash text NOT NULL
      );
      CREATE TABLE documents (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid()
      );
      CREATE TABLE document_content (
        content_ref uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        content text NOT NULL
      );
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE document_content, documents, players');
  }
}
