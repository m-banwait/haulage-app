-- Runs only the first time the database volume is created.
-- Automated tests use their own databases so they never touch real or demo data.
CREATE DATABASE haulage_test OWNER haulage;
CREATE DATABASE haulage_e2e OWNER haulage;
