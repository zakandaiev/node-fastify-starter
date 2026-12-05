  test('describe the {{nouns}} as the table {{table}} holds them, in the order of its columns, but for their user, told not at all', () => {
    const { {{table}}: table } = tables;
    const columnOrder = table.columnOrder.filter((column) => !{{SINGULAR}}_UNTOLD_COLUMNS.includes(column));

    assert.deepEqual([...Object.keys({{singular}}Properties).map((key) => camelToSnakeKey(key)), ...{{SINGULAR}}_UNTOLD_COLUMNS].toSorted(), table.columnOrder.toSorted());
    assertDescribes({{singular}}Properties, { ...table, columnOrder });
  });

