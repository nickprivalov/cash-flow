-- Short visible note on a moneyline ("0% interest until 03/2027"), optional end date.
ALTER TABLE moneylines
	ADD COLUMN callout text NOT NULL DEFAULT '',
	ADD COLUMN callout_until date;
