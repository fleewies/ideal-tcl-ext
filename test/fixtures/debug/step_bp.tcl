proc inner {n} {
    set first 0
    set twice [expr {$n * 2}]
    return $twice
}

proc mid {n} {
    # A comment.
    set z [inner $n]
    return $z

}
proc outer {items} {
    set sum 0
    foreach i $items {
        set sum [expr {$sum + [mid $i]}]
    }
    return $sum
}
set r [outer {1 2 3}]
puts "result $r"
puts end
