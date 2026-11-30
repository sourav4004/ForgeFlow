#!/bin/bash
set -e

# Create dedicated, disposable databases for development and integration testing
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<-EOSQL
    CREATE DATABASE flowforge_dev;
    CREATE DATABASE flowforge_test;
EOSQL

