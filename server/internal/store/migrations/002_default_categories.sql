-- Starter categories. Rename, delete or add your own in the app.
WITH parents(name, kind, color, icon, sort_order) AS (
  VALUES
    ('Income',        'income',  '#4dd0e1', 'payments',        0),
    ('Housing',       'expense', '#ffb74d', 'home',            1),
    ('Food',          'expense', '#ff8a65', 'restaurant',      2),
    ('Transport',     'expense', '#81c784', 'directions_car',  3),
    ('Bills',         'expense', '#9575cd', 'receipt_long',    4),
    ('Shopping',      'expense', '#f06292', 'shopping_bag',    5),
    ('Health',        'expense', '#4db6ac', 'favorite',        6),
    ('Entertainment', 'expense', '#ba68c8', 'theaters',        7),
    ('Personal',      'expense', '#90a4ae', 'person',          8)
),
ins AS (
  INSERT INTO categories (name, kind, color, icon, sort_order)
  SELECT name, kind, color, icon, sort_order FROM parents
  RETURNING id, name, kind
)
INSERT INTO categories (name, parent_id, kind, sort_order)
SELECT c.child, ins.id, ins.kind, c.ord
FROM (VALUES
  ('Income', 'Paycheck', 0), ('Income', 'Interest', 1), ('Income', 'Other income', 2),
  ('Housing', 'Rent / mortgage', 0), ('Housing', 'Maintenance', 1), ('Housing', 'Insurance', 2),
  ('Food', 'Groceries', 0), ('Food', 'Dining out', 1), ('Food', 'Coffee', 2),
  ('Transport', 'Fuel', 0), ('Transport', 'Auto insurance', 1), ('Transport', 'Parking & tolls', 2),
  ('Bills', 'Utilities', 0), ('Bills', 'Phone & internet', 1), ('Bills', 'Subscriptions', 2),
  ('Shopping', 'Household', 0), ('Shopping', 'Clothing', 1), ('Shopping', 'Electronics', 2),
  ('Health', 'Medical', 0), ('Health', 'Pharmacy', 1), ('Health', 'Fitness', 2),
  ('Entertainment', 'Games', 0), ('Entertainment', 'Books', 1), ('Entertainment', 'Events', 2),
  ('Personal', 'Gifts', 0), ('Personal', 'Kids', 1), ('Personal', 'Pets', 2)
) AS c(parent, child, ord)
JOIN ins ON ins.name = c.parent;
