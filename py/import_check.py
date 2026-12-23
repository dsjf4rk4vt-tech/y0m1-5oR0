"""
読み込むファイル(バックアップ・記録)の中身を、取り込む前に調べる。

形の崩れた記録が1件でも入ると、一覧が開かなくなったり、画面に出すときに困ったりするため、
ここを通った記録・お気に入りだけを保存する。
    ・足りない・型の違う項目のうち、なくても困らないもの(タグ・メモなど)は、空にして取り込む
    ・問題や作問条件がおかしいものは、ValueErrorにして、その1件だけを取り込まない
    ・繰り上がりなどの指標は、ファイルの値を使わず、項から測り直す

このファイルは画面表示にもファイルの読み書きにも依存しない。
"""

import json
import math
from datetime import datetime

import condition_rows
import problem_metrics
import records_store


#桁数・口数・問題数として認める上限。画面で作れる上限より広くしてある(前の版で作った記録のため)
MAX_DIGITS=200
MAX_COUNT=1000

#作問条件の任意項目(problem_generator.pyのconfig)の、値の種類
INT_OPTIONS=(
    "NEGATIVE_RATIO","AUTO_NEGATIVE_RATIO_MIN","AUTO_NEGATIVE_RATIO_MAX","MAX_CONSECUTIVE_NEGATIVES",
    "CROSSINGS_MIN","CROSSINGS_MAX","SAME_DIGIT_CAP","SAME_DIGIT_MARGIN",
    "SEQ_MIN","SEQ_MAX","BURST_MIN","BURST_MAX",
)
BOOL_OPTIONS=(
    "LEADING_DIGIT_BY_LENGTH","LEADING_DIGIT_AVOID_PREVIOUS","CROSS_TERM_DIGIT_RULE",
    "ALLOW_NEGATIVE_FIRST","ALLOW_NEGATIVE_LAST","ALLOW_RELAXED",
)
CHOICE_OPTIONS={
    "FINAL_SIGN":("positive","negative","any"),
    "CROSSING_DEPTH":("any","digits","same","shallow"),
    "COMPLEMENT_EXTENSION":("forbid","allow"),
    "DIGIT_COVERAGE":("all","ends"),
    "SAME_DIGIT_MODE":("strict","loose"),
    "CARRY_LEVEL":("low","mid","high"),
}
TIME_OPTION="TIME_LIMIT_SECONDS"
OPTIONS=INT_OPTIONS+BOOL_OPTIONS+tuple(CHOICE_OPTIONS)+(TIME_OPTION,)


#==============================
# 値の種類
#==============================

def _is_int(value):
    return isinstance(value,int) and not isinstance(value,bool)


def _is_number(value):
    return _is_int(value) or (isinstance(value,float) and math.isfinite(value))


def _text(value):
    return value if isinstance(value,str) else ""


def _text_list(value):
    return [text for text in value if isinstance(text,str)] if isinstance(value,list) else []


def _created_at(value):
    """作成日時。日時として読めなければ空にする(一覧では、いちばん古いものとして並ぶ)。"""
    try:
        datetime.fromisoformat(value)
        return value
    except (TypeError,ValueError):
        return ""


#==============================
# JSONの読み取り
#==============================

def _finite_float(text):
    value=float(text)
    if not math.isfinite(value):
        raise ValueError("大きすぎる数が入っています")
    return value


def _reject_constant(name):
    raise ValueError(f"使えない値({name})が入っています")


def load_json(text):
    """JSONを読む。NaN・Infinity(JSONとして正しくなく、画面側で読めない)や、読めない形はValueErrorにする。"""
    try:
        return json.loads(text,parse_float=_finite_float,parse_constant=_reject_constant)
    except RecursionError as error:
        raise ValueError("入れ子が深すぎます") from error


#==============================
# 作問条件・問題
#==============================

def _check_condition(row,needs_num=True):
    """作問条件の1行を調べ、整えた写しを返す。"""
    if not isinstance(row,dict):
        raise ValueError("作問条件の形が正しくありません")
    row=dict(row)
    limits=[("MIN","桁数",MAX_DIGITS),("MAX","桁数",MAX_DIGITS),("UNIT","口数",MAX_COUNT)]
    if needs_num:
        limits.append(("NUM","問題数",MAX_COUNT))
    for key,label,most in limits:
        if not (_is_int(row.get(key)) and 1<=row[key]<=most):
            raise ValueError(f"作問条件の{label}が正しくありません")

    modes=row["SUBS"] if row.get("SUBS") else [row.get("SUB")]
    if not isinstance(modes,list) or not all(mode is None or (_is_int(mode) and mode in (1,0,-1)) for mode in modes):
        raise ValueError("作問条件の計算モードが正しくありません")

    for key in OPTIONS:
        if key not in row:
            continue
        value=row[key]
        if value is None:
            del row[key]   #「指定なし」と同じ
        elif not ((key in INT_OPTIONS and _is_int(value))
                  or (key in BOOL_OPTIONS and isinstance(value,bool))
                  or (key in CHOICE_OPTIONS and isinstance(value,str) and value in CHOICE_OPTIONS[key])
                  or (key==TIME_OPTION and _is_number(value))):
            raise ValueError(f"作問条件({key})の値が正しくありません")
    return row


def _check_item(item):
    """1問を調べ、整えた写しを返す。指標は項から測り直す。"""
    if not isinstance(item,dict):
        raise ValueError("問題の形が正しくありません")
    terms=item.get("terms")
    if not (isinstance(terms,list) and 1<=len(terms)<=MAX_COUNT
            and all(_is_int(term) and abs(term)<10**MAX_DIGITS for term in terms)):
        raise ValueError("問題の項が正しくありません")
    if not _is_int(item.get("answer")) or item["answer"]!=sum(terms):
        raise ValueError("問題の答えが、項の合計と合いません")
    seconds=item.get("playback_time")
    return {
        **item,
        "metrics":problem_metrics.measure_problem(terms),
        "relaxed":_text_list(item.get("relaxed")),
        "playback_time":seconds if _is_number(seconds) and seconds>=0 else None,
        "memo":_text(item.get("memo")),
    }


#==============================
# 記録・お気に入り
#==============================

def check_record(record):
    """記録1件を調べ、保存してよい形(v3)にして返す。取り込めないものはValueErrorにする。"""
    if not isinstance(record,dict) or not isinstance(record.get("config"),dict):
        raise ValueError("記録の形式ではありません")
    version=record.get("format_version")
    if _is_int(version) and version>records_store.FORMAT_VERSION:
        raise ValueError("新しい版で作られた記録です。ページを読み込み直してから、もう一度お試しください")
    try:
        record=records_store._upgrade_record(dict(record))
    except (KeyError,TypeError,AttributeError,IndexError) as error:
        raise ValueError("記録の形が正しくありません") from error

    if not isinstance(record["items"],list) or not record["items"]:
        raise ValueError("問題が1つも入っていません")
    rows=[_check_condition(row) for row in record["rows"]]
    items=[]
    for item in record["items"]:
        item=_check_item(item)
        row_index=item.get("row")
        if not (_is_int(row_index) and 0<=row_index<len(rows)):
            raise ValueError("問題と作問条件の対応が正しくありません")
        if item.get("sub") not in condition_rows.modes_of(rows[row_index]) or isinstance(item.get("sub"),bool):
            raise ValueError("問題の計算モードが、作問条件と合いません")
        items.append(item)
    return {
        **record,
        "display_name":_text(record.get("display_name")).strip() or "名前のない記録",
        "created_at":_created_at(record.get("created_at")),
        "tags":records_store.parse_tags(_text_list(record.get("tags"))),
        "rows":rows,
        "items":items,
    }


def check_favorite(favorite):
    """お気に入り1件を調べ、保存してよい形にして返す。取り込めないものはValueErrorにする。"""
    if not isinstance(favorite,dict) or not isinstance(favorite.get("source"),dict):
        raise ValueError("お気に入りの形式ではありません")
    if not isinstance(favorite.get("id"),str) or not favorite["id"]:
        raise ValueError("お気に入りの形式ではありません")
    source=favorite["source"]
    if not (_is_int(source.get("problem_number")) and source["problem_number"]>=1):
        raise ValueError("お気に入りの出典が正しくありません")
    checked={
        **favorite,
        "created_at":_created_at(favorite.get("created_at")),
        "config":_check_condition(favorite.get("config"),needs_num=False),
        "item":_check_item(favorite.get("item")),
        "source":{
            "record_id":source["record_id"] if isinstance(source.get("record_id"),str) else None,
            "record_name":_text(source.get("record_name")),
            "problem_number":source["problem_number"],
        },
        "tags":records_store.parse_tags(_text_list(favorite.get("tags"))),
    }
    if not _text(favorite.get("name")).strip():
        checked.pop("name",None)
    return checked
