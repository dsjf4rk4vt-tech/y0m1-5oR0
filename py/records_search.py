"""
記録・お気に入りの絞り込み(検索)。

このファイルはTkinterにも、ファイルの読み書きにも依存しない。
records_store.load_records() / favorites_store.load_favorites() が返す要約情報の
リストを受け取り、条件(criteria)に合うものだけを返す。

criteria(絞り込み条件)は辞書で、指定しなかった項目は「条件なし」として扱う:
    "text"         : 文字列。空白で区切った語がすべて含まれるものに一致(名前・条件の要約・タグ・メモが対象)
    "digit_from"/"digit_to"   : 桁数の範囲。記録の桁範囲(例 4〜7桁)が、この範囲と重なるものに一致
    "unit_from"/"unit_to"     : 口数の範囲
    "num_from"/"num_to"       : 問題数の範囲(記録のみ。お気に入りでは無視)
    "modes"        : 計算モードのリスト(1=加算, 0=加減算, -1=マイナス算)のどれか
                     (ランダムモードの行は、抽選するモードのどれかに当てはまればよい)
                     条件が複数ある記録では、桁数・口数・計算モードのすべてに合う行が
                     1つでもあれば一致
    "tags"         : タグのリスト。すべてのタグが付いているものに一致
    "date_from"/"date_to"     : 作成日の範囲("YYYY-MM-DD"形式の文字列)
    "has_memo"     : True=メモがあるもの / False=メモが無いもの
    "played"       : True=再生済みを含むもの / False=未再生のもの
    "has_relaxed"  : True=条件を満たせず妥協した問題を含むもの
    "carry_from"/"carry_to"         : 繰り上がり・繰り下がりの回数の範囲(作成結果の目盛りと同じ数。
                                       記録は1問あたりの平均、お気に入りは1問の値)
    "seq_from"/"seq_to"             : 連続の最長の範囲(記録は、いちばん長い問題の値)
    "burst_from"/"burst_to"         : 一括の最長の範囲(同上)
    "crossings_from"/"crossings_to" : マイナスになった回数の範囲(記録は1問あたりの平均、お気に入りは1問の値)
"""


def _lower_contains_all(haystack,query):
    """空白で区切った語が、すべてhaystack(大文字小文字を区別しない)に含まれるか。"""
    haystack=haystack.lower()
    return all(word in haystack for word in query.lower().split())


def _in_range(value,lower,upper):
    """valueがlower以上upper以下か(lower/upperがNoneなら、その側は条件なし)。
    条件があるのにvalueが不明(None)なら、一致しないものとして扱う。"""
    if lower is None and upper is None:
        return True
    if value is None:
        return False
    if lower is not None and value<lower:
        return False
    if upper is not None and value>upper:
        return False
    return True


def _digit_range_overlaps(digit_min,digit_max,lower,upper):
    """問題の桁範囲[digit_min,digit_max]が、指定範囲[lower,upper]と重なるか。"""
    if lower is None and upper is None:
        return True
    if digit_min is None or digit_max is None:
        return False
    if lower is not None and digit_max<lower:
        return False
    if upper is not None and digit_min>upper:
        return False
    return True


def _row_matches(row,criteria):
    """条件1行が、桁数・口数・計算モードの条件すべてに合うか。"""
    modes=criteria.get("modes")
    return (
        _digit_range_overlaps(row["digit_min"],row["digit_max"],
                              criteria.get("digit_from"),criteria.get("digit_to"))
        and _in_range(row["unit"],criteria.get("unit_from"),criteria.get("unit_to"))
        and (not modes or any(mode in modes for mode in row["modes"]))
    )


def _matches_common(entry,criteria,searchable_text):
    """記録・お気に入りに共通する条件(文字・桁・口・モード・タグ・日付・メモ)を判定する。"""
    query=(criteria.get("text") or "").strip()
    if query and not _lower_contains_all(searchable_text,query):
        return False

    if not any(_row_matches(row,criteria) for row in entry["rows"]):
        return False

    wanted_tags=criteria.get("tags")
    if wanted_tags:
        entry_tags_lower={tag.lower() for tag in entry["tags"]}
        if not all(tag.lower() in entry_tags_lower for tag in wanted_tags):
            return False

    created_date=entry["created_at"][:10]
    date_from=criteria.get("date_from")
    date_to=criteria.get("date_to")
    if date_from and created_date<date_from:
        return False
    if date_to and created_date>date_to:
        return False

    has_memo=criteria.get("has_memo")
    if has_memo is not None and bool(entry["memo_text"].strip())!=has_memo:
        return False

    return (
        _in_range(entry["longest_seq"],criteria.get("seq_from"),criteria.get("seq_to"))
        and _in_range(entry["longest_burst"],criteria.get("burst_from"),criteria.get("burst_to"))
    )


def filter_records(records,criteria):
    """記録の要約(records_store.load_records()の結果)を、条件で絞り込む。"""
    result=[]
    for record in records:
        searchable_text=" ".join(
            [record["display_name"],record["summary"],record["rows_text"],record["memo_text"]]+record["tags"]
        )
        if not _matches_common(record,criteria,searchable_text):
            continue

        if not _in_range(record["num"],criteria.get("num_from"),criteria.get("num_to")):
            continue

        played=criteria.get("played")
        if played is not None and (record["played_count"]>0)!=played:
            continue

        has_relaxed=criteria.get("has_relaxed")
        if has_relaxed is not None and (record["relaxed_count"]>0)!=has_relaxed:
            continue

        if not _in_range(
            record["carry_average"],criteria.get("carry_from"),criteria.get("carry_to")
        ):
            continue
        if not _in_range(
            record["crossings_average"],
            criteria.get("crossings_from"),criteria.get("crossings_to")
        ):
            continue

        result.append(record)
    return result


def filter_favorites(favorites,criteria):
    """お気に入りの要約(favorites_store.load_favorites()の結果)を、条件で絞り込む
    (問題数の条件は、お気に入りが1問ずつなので無視する)。"""
    result=[]
    for favorite in favorites:
        searchable_text=" ".join(
            [favorite["display_name"],favorite["summary"],favorite["memo_text"]]
            +favorite["tags"]
        )
        if not _matches_common(favorite,criteria,searchable_text):
            continue

        played=criteria.get("played")
        if played is not None and favorite["played"]!=played:
            continue

        has_relaxed=criteria.get("has_relaxed")
        if has_relaxed is not None and favorite["relaxed"]!=has_relaxed:
            continue

        if not _in_range(favorite["carry"],criteria.get("carry_from"),criteria.get("carry_to")):
            continue
        if not _in_range(
            favorite["crossings"],
            criteria.get("crossings_from"),criteria.get("crossings_to")
        ):
            continue

        result.append(favorite)
    return result


def collect_all_tags(*entry_lists):
    """記録・お気に入りの要約リスト(複数可)から、使われているタグを重複なく集める
    (タグの入力補助・絞り込み用)。"""
    tags=[]
    for entries in entry_lists:
        for entry in entries:
            for tag in entry["tags"]:
                if tag not in tags:
                    tags.append(tag)
    return sorted(tags)


#種類(計算モード)で並べ替えるときの順番。これ以外(ランダムモードや、複数の種類が混ざる記録)は最後
MODE_ORDER={1:0,0:1,-1:2}
MIXED_MODE_ORDER=3


def sort_values(entry):
    """記録・お気に入りの要約1件から、一覧の並べ替えに使う値を取り出す(並べ替えは画面側で行う)。
    条件が複数ある記録では、桁数は全部の行の最小と最大、口数はいちばん多い行の値を使う。
    分からない値はNone。"""
    def values(key):
        return [row[key] for row in entry["rows"] if row[key] is not None]

    modes={mode for row in entry["rows"] for mode in row["modes"]}
    return {
        "created":entry["created_at"],
        "name":entry["display_name"],
        "digit_min":min(values("digit_min"),default=None),
        "digit_max":max(values("digit_max"),default=None),
        "unit":max(values("unit"),default=None),
        "num":entry.get("num",1),   #お気に入りは1問ずつ
        "mode":MODE_ORDER.get(next(iter(modes)),MIXED_MODE_ORDER) if len(modes)==1 else MIXED_MODE_ORDER,
    }


def describe_criteria(criteria):
    """絞り込み条件を、画面に出せる短い日本語にする(条件なしなら空文字)。"""
    parts=[]

    def range_text(label,lower,upper):
        if lower is None and upper is None:
            return None
        if lower is not None and upper is not None:
            return f"{label}{lower}~{upper}"
        return f"{label}{lower}以上" if lower is not None else f"{label}{upper}以下"

    for text in (
        range_text("桁",criteria.get("digit_from"),criteria.get("digit_to")),
        range_text("口",criteria.get("unit_from"),criteria.get("unit_to")),
        range_text("問",criteria.get("num_from"),criteria.get("num_to")),
        range_text("繰上・繰下",criteria.get("carry_from"),criteria.get("carry_to")),
        range_text("連続",criteria.get("seq_from"),criteria.get("seq_to")),
        range_text("一括",criteria.get("burst_from"),criteria.get("burst_to")),
        range_text("マイナス通過",criteria.get("crossings_from"),criteria.get("crossings_to")),
    ):
        if text:
            parts.append(text)

    mode_labels={1:"加算",0:"加減算",-1:"マイナス算"}
    if criteria.get("modes"):
        parts.append("/".join(mode_labels[m] for m in criteria["modes"]))
    if criteria.get("tags"):
        parts.append("タグ:"+",".join(criteria["tags"]))
    if criteria.get("date_from") or criteria.get("date_to"):
        parts.append(f"日付{criteria.get('date_from') or ''}~{criteria.get('date_to') or ''}")
    if criteria.get("has_memo") is not None:
        parts.append("メモあり" if criteria["has_memo"] else "メモなし")
    if criteria.get("played") is not None:
        parts.append("再生済み" if criteria["played"] else "未再生")
    if criteria.get("has_relaxed"):
        parts.append("妥協あり")
    return " ".join(parts)
