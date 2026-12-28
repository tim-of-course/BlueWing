-- A verified email signs in to one active membership. Stored in lowercase.
ALTER TABLE members ADD COLUMN email TEXT;
CREATE UNIQUE INDEX member_email ON members(email) WHERE email IS NOT NULL AND disabled=0;
